import { antigravityRoot } from '../engine/antigravityPlatform.js'
import type { RemoteSwarmMcpContext } from '../remoteSwarm/types.js'
import type { RemoteSwarmLocation } from '../remoteSwarmLocks.js'
import { remoteSwarmLocationForSession as locationAtRoot } from '../contracts/remoteSwarmBinding.js'
export {
  activeRuntimeBySession,
  lookupRemoteSwarmRuntimeForSession,
  deterministicSwarmUuid,
} from '../contracts/remoteSwarmBinding.js'

/** Process-local registry binding active coordinator & worker sessions to their
 *  HMAC-signed RemoteSwarm caller tokens for MCP subprocess env injection. */
export const activeMcpContexts = new Map<string, RemoteSwarmMcpContext>()

export function lookupRemoteSwarmMcpContext(sessionKey: string): RemoteSwarmMcpContext | undefined {
  return activeMcpContexts.get(sessionKey.trim())
}

export function remoteSwarmLocationForSession(
  sessionKey: string,
  rootBase: string = antigravityRoot(),
): RemoteSwarmLocation {
  return locationAtRoot(sessionKey, rootBase)
}
