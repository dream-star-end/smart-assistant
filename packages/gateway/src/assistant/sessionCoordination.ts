import { isAssistantPrimarySessionId } from '@openclaude/protocol'
import type { DelegateContextClaims } from '../delegateContext.js'
import type { AssistantRoutesIo, OwnedSession } from '../routes/assistant.js'
import type { AgentSession } from '../sessionTypes.js'
import { AssistantError, sameAssistantUserId } from './operations.js'
import { isAssistantOrchestratorSession } from './orchestratorGuard.js'

type Turn = Pick<AgentSession,
  'agentId' | 'sessionKey' | 'channel' | 'peerId' | 'userId' | '_runningClientMessageId' |
  '_activeClientTurnCount' | '_activeTurnCount' | '_advisorTurn' | '_collabModeTurn' | '_currentTurnTraceId'
>

export interface PersonalCoordination extends Pick<AssistantRoutesIo, 'owner' | 'list' | 'peek' | 'send'> {
  uid: string
  lookup(key: string): Turn | undefined
  audit(event: { action: string; userId: string; source?: string; target?: string; jobId?: string }): void
}

function denied(): never {
  throw new AssistantError(403, 'ASSISTANT_ORCHESTRATOR_REQUIRED')
}

function busy(turn: Turn | undefined) {
  return Boolean(turn?._runningClientMessageId || turn?._activeClientTurnCount || turn?._activeTurnCount)
}

// Narrow per-request capability. Never put an ordinary chat into the orchestrator set:
// that mode changes the tool allowlist and authorizes unrelated management endpoints.
export function scopePersonalCoordination(
  io: AssistantRoutesIo, signed: DelegateContextClaims, userId: string, action: string, targetId: string,
): AssistantRoutesIo {
  const port = io.coordination
  if (!port || port.uid !== userId || signed.v !== 1 || signed.depth !== 0 || signed.agentId !== 'main' ||
      !['list', 'peek', 'send'].includes(action) || isAssistantPrimarySessionId(targetId)) denied()
  const source = signed.sessionKey
  const turn = port.lookup(source)
  const messageId = turn?._runningClientMessageId
  // Origin-injected messages must not become another coordinator (A → B → C / A).
  if (!turn || !messageId || /^(sta-cb-|lsc-|cron-)/.test(messageId) ||
      turn.channel !== 'webchat' || turn.agentId !== signed.agentId || turn.sessionKey !== source ||
      isAssistantPrimarySessionId(turn.peerId) || turn._advisorTurn || turn._collabModeTurn === 'advisor' ||
      (turn.userId !== 'default' && !sameAssistantUserId(turn.userId, userId)) ||
      (signed.traceId && signed.traceId !== turn._currentTurnTraceId)) denied()

  function recheck() {
    if (port?.lookup(source) !== turn || turn?._runningClientMessageId !== messageId ||
        !io.inbox.sessionCoordinationEnabled(userId)) denied()
  }
  recheck()
  const activity = (s: OwnedSession) => busy(port.lookup(`agent:${s.agentId}:webchat:dm:${s.sessionId}`))
  const event = { action, userId, source: turn.peerId, target: targetId || undefined }

  return {
    ...io,
    owner: port.owner,
    async list(uid, includeArchived, limit) {
      const rows = await port.list(uid, includeArchived, limit)
      recheck()
      port.audit(event)
      return rows.map(row => ({ ...row, runningHere: activity(row) }))
    },
    async peek(uid, id, limit, projection) {
      const messages = await port.peek(uid, id, limit, projection)
      recheck()
      port.audit(event)
      return messages
    },
    async send(uid, target, message, operationId) {
      recheck()
      if (isAssistantOrchestratorSession(target.sessionId)) denied()
      if (activity(target)) throw new AssistantError(409, 'SESSION_NOT_AVAILABLE')
      // Master atomically admits the target turn; this check is only a fast busy rejection.
      const receipt = await port.send(uid, target, message, operationId)
      port.audit({ ...event, jobId: receipt.jobId })
      return receipt
    },
  }
}
