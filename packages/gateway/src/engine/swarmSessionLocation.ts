import { antigravityRoot } from './antigravityPlatform.js'
import type { RemoteSwarmLocation } from '../remoteSwarmLocks.js'
import { remoteSwarmLocationForSession as locationAtRoot } from '../contracts/remoteSwarmBinding.js'

export function remoteSwarmLocationForSession(
  sessionKey: string,
  rootBase: string = antigravityRoot(),
): RemoteSwarmLocation {
  return locationAtRoot(sessionKey, rootBase)
}
