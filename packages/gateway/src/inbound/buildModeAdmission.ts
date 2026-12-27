import { parseBuildMode, type BuildMode } from '@openclaude/protocol'
import { isTopLevelCollabAgent, isTopLevelInteractiveSessionKey } from '../agentVisibility.js'
import { userSentTurnFrames } from '../contracts/routeWireFrames.js'
import type { ExtendedInboundMessage } from './types.js'

// A mode is a request for a workflow, never an authority or a sticky session option.
// Check the raw, admitted user message, before quotes/history/agent prefixes are attached.
export function admittedBuildMode(
  frame: ExtendedInboundMessage, sessionKey: string, agentId: string,
): BuildMode | undefined {
  const text = frame.content.text
  if (typeof text !== 'string' || !text.startsWith('[')) return
  if (frame.channel !== 'webchat' || frame.peer.kind !== 'dm' || !userSentTurnFrames.has(frame) ||
      !isTopLevelCollabAgent(agentId) || !isTopLevelInteractiveSessionKey(sessionKey) ||
      !/^(?:webh?|prompt-queue):/.test(frame.idempotencyKey) ||
      frame._syntheticBarrierOwner !== undefined || frame._onSyntheticQueued !== undefined ||
      frame.content.imageEdit) return
  return parseBuildMode(text)?.mode
}
