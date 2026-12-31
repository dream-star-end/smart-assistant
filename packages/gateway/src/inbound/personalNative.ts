import { isTopLevelCollabAgent, isTopLevelInteractiveSessionKey } from '../agentVisibility.js'
import { userSentTurnFrames } from '../contracts/routeWireFrames.js'
import { isRegisteredAssistantOrchestrator } from '../engine/assistantOrchestratorHook.js'
import { isEngineLocalTurnExempt, type TurnExecutionDescriptor } from '../modelAuthority.js'
import type { AgentSession } from '../sessionTypes.js'
import type { ExtendedInboundMessage, ExtractedTurnOptions } from './types.js'

export interface PersonalNativeTurn {
  frame: ExtendedInboundMessage
  session: AgentSession
  turnOpts: ExtractedTurnOptions
  authority?: TurnExecutionDescriptor
}

// The user-sent marker is a WeakSet membership, not a field supplied by a client.
export function allowsPersonalNative({ frame, session, turnOpts, authority }: PersonalNativeTurn): boolean {
  return isEngineLocalTurnExempt() && userSentTurnFrames.has(frame) &&
    frame.channel === 'webchat' && frame.peer.kind === 'dm' &&
    frame._syntheticBarrierOwner === undefined && frame._onSyntheticQueued === undefined &&
    !frame.content.recovery && !frame.roundtableHandoff && !frame.content.imageEdit &&
    isTopLevelInteractiveSessionKey(session.sessionKey) && isTopLevelCollabAgent(session.agentId) &&
    !session.parentSessionKey && !isRegisteredAssistantOrchestrator(session.sessionKey) &&
    turnOpts.inboundCollabMode !== 'advisor' && session.executionTarget?.kind === 'local' &&
    session.runner.executionTarget?.kind !== 'remote' && !session.runner.executionBackend &&
    session.runner.engineId === 'codex' && !authority?.executionBackend &&
    (!authority || authority.engine === 'codex') && turnOpts.safeCodexRoute?.requiresOpenaiAuth === true
}

// Derive suggestions only from an admitted web user's own text. A callback
// delivered to their DM, a masked continuation, or a file by itself is not
// an instruction to look up a guide.
export function allowsAutoNative(turn: PersonalNativeTurn): boolean {
  const { frame, turnOpts, session } = turn
  const { text, displayText } = frame.content
  return typeof text === 'string' && !!text.trim() && (displayText == null || displayText === text) &&
    /^(?:webh?|prompt-queue):/.test(frame.idempotencyKey) &&
    !/^(?:sta-cb-|lsc-|cron-)/.test(frame.clientMessageId ?? '') &&
    allowsPersonalNative(turn) && turnOpts.inboundCollabMode === 'solo' && session.agentId === 'main' &&
    !turnOpts.swarmMode && !turnOpts.safeExpertTeam
}
