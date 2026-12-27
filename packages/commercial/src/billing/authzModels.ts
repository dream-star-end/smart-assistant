// Compatibility for non-proxy callers. Both API and container identities
// consume the same admission policy, never a copy of the billing cache.
export { canUseModel, type CanUseModelDeps, type CanUseModelInput } from '../http/proxy/upstreamModelAccess.js'
