// Admin reads keep their original TTL. Background refresh writes into the same adapter-owned cache.
import { grokUsageCache, type GrokUsageSnapshot } from '../providers/grokAccountUsage.js'
export {
  type GrokUsageSnapshot,
  GrokUsageUnavailableError,
  emptyGrokUsageSnapshot,
  maskEmail,
  applyCreditsBilling,
  applyMonthlyBilling,
  applyUserSubscription,
  buildGrokUsageHeaders,
  type GrokUsageRequestFn,
  type FetchGrokAccountUsageArgs,
  fetchGrokAccountUsage,
  GROK_USAGE_UPSTREAM_BASE_URL,
  setCachedGrokUsage,
} from '../providers/grokAccountUsage.js'

export const GROK_USAGE_CACHE_TTL_MS = 60_000

export function getCachedGrokUsage(accountId: string, now: number = Date.now()): GrokUsageSnapshot | null {
  return grokUsageCache.read(accountId, now, GROK_USAGE_CACHE_TTL_MS)
}

export function clearGrokUsageCache(): void {
  grokUsageCache.clear()
}
