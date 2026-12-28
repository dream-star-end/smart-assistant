// The account pool and upstream adapter must share one dispatcher cache.
// Keep the historical account-pool API without instantiating a second cache.
export {
  type EgressTargetMtls,
  type EgressTarget,
  type EgressResolution,
  type EgressBinding,
  EGRESS_DISPATCHER_CACHE_MAX,
  EGRESS_DISPATCHER_CLOSE_TIMEOUT_MS,
  getDispatcherForAccount,
  resolveAccountEgressDispatcher,
  closeAllEgressDispatchers,
  _clearEgressDispatcherCacheForTest,
  _egressDispatcherCacheSizeForTest,
} from '../providers/accountEgress.js'

export { directEgressDispatcher } from '../http/proxy/upstreamDirectEgress.js'
