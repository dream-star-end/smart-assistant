import type { RemoteSwarmMcpContext } from '../remoteSwarm/types.js'

/** Process-local registry binding active coordinator & worker sessions to their
 *  HMAC-signed RemoteSwarm caller tokens for MCP subprocess env injection. */
export const activeMcpContexts = new Map<string, RemoteSwarmMcpContext>()

export function lookupRemoteSwarmMcpContext(sessionKey: string): RemoteSwarmMcpContext | undefined {
  return activeMcpContexts.get(sessionKey.trim())
}
