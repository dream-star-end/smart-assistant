import type { RemoteSwarmMcpContext } from '../remoteSwarm/types.js'
import {
  hasProjectedDelegatesForParent,
  mergeProjectedDelegatesIntoSwarmSnapshot,
  subscribeProjectedDelegatesForParent,
} from './hybridBoardView.js'

/** Process-local registry binding active coordinator & worker sessions to their
 *  HMAC-signed RemoteSwarm caller tokens for MCP subprocess env injection. */
export const activeMcpContexts = new Map<string, RemoteSwarmMcpContext>()

export function lookupRemoteSwarmMcpContext(sessionKey: string): RemoteSwarmMcpContext | undefined {
  return activeMcpContexts.get(sessionKey.trim())
}

/** Shared read side for the engine's remote MCP and hybrid board projections. */
export const engineSwarmReads = Object.freeze({
  lookupMcpContext: lookupRemoteSwarmMcpContext,
  delegates: Object.freeze({
    has: hasProjectedDelegatesForParent,
    merge: mergeProjectedDelegatesIntoSwarmSnapshot,
    subscribe: subscribeProjectedDelegatesForParent,
  }),
})
