import { antigravityRoot } from '../engine/antigravityPlatform.js'
import type { RemoteSwarmLocation } from '../remoteSwarmLocks.js'
import { remoteSwarmLocationForSession as locationAtRoot } from '../contracts/remoteSwarmBinding.js'
export {
  activeRuntimeBySession,
  lookupRemoteSwarmRuntimeForSession,
  deterministicSwarmUuid,
} from '../contracts/remoteSwarmBinding.js'

export { activeMcpContexts, lookupRemoteSwarmMcpContext } from '../engine/swarmMcpView.js'

export function remoteSwarmLocationForSession(
  sessionKey: string,
  rootBase: string = antigravityRoot(),
): RemoteSwarmLocation {
  return locationAtRoot(sessionKey, rootBase)
}
