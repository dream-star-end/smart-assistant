// Each adapter owns a separate map. A cache entry is fresh through
// (and including) its TTL, and the sweeper's observation time is retained.
export function createUsageSnapshotCache<T>() {
  const entries = new Map<string, { at: number; snap: T }>()
  return {
    read(accountId: string, now: number, ttl: number): T | null {
      const hit = entries.get(accountId)
      if (!hit) return null
      if (now - hit.at > ttl) {
        entries.delete(accountId)
        return null
      }
      return hit.snap
    },
    publish(accountId: string, snap: T, now = Date.now()): void {
      entries.set(accountId, { at: now, snap })
    },
    clear(accountId?: string): void {
      if (accountId === undefined) entries.clear()
      else entries.delete(accountId)
    },
  }
}
