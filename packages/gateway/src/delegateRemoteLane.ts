/** Legacy delegation import path. Swarm and delegated workers use the
 * same remote-pool reservation, release receipt and owner-generation fence. */
export {
  acquireDelegateRemoteLane,
  releaseDelegateRemoteLaneSession,
  resolveMasterInternalEndpoint,
  type DelegateRemoteLaneLog,
  type DelegateRemoteLaneReleaseResult,
  type DelegateRemoteLaneLease,
  type DelegateRemoteLaneAcquire,
} from './remotePool/workerLaneLease.js'
