/** Admin and routing use a single cache per process; invalidation stays synchronous. */
export {
  getDegradedProviders,
  getProviderRoutingAvailability,
  getHealthDegradedProviders,
  getProviderQuotaBlock,
  invalidateDegradedProvidersCache,
  _resetGateForTest,
  type ProviderQuotaBlock,
  type ProviderRoutingAvailability,
} from "../providers/providerAvailability.js";
