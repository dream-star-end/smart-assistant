// Admin reads keep their original TTL. Background refresh writes into the same adapter-owned cache.
import { cursorUsageCache, type CursorUsageSnapshot } from '../providers/cursorSessionUsage.js'
export {
  CURSOR_API2_ORIGIN,
  CURSOR_WEB_ORIGIN,
  type CursorUsageSnapshot,
  type CursorSessionUsageInput,
  type CursorSessionUsageOptions,
  emptySnapshot,
  applyCurrentPeriodUsage,
  applyPlanInfo,
  applyHardLimit,
  applyAggregatedUsageEvents,
  applyUsageSummary,
  applyStripeProfile,
  applySandUsageStatus,
  applySandAccessStatus,
  applySuperGrokStatus,
  buildCursorApi2Headers,
  buildCursorWebHeaders,
  fetchCursorSessionUsage,
  CursorUsageUnavailableError,
  setCachedCursorUsage,
} from '../providers/cursorSessionUsage.js'

export const CURSOR_USAGE_CACHE_TTL_MS = 60_000

export function getCachedCursorUsage(accountId: string, nowMs = Date.now(), ttlMs = CURSOR_USAGE_CACHE_TTL_MS): CursorUsageSnapshot | null {
  return cursorUsageCache.read(accountId, nowMs, ttlMs)
}

export function clearCursorUsageCache(accountId?: string): void {
  cursorUsageCache.clear(accountId)
}
