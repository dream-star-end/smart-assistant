/**
 * Sliding-window per-key RPM limiter + per-key concurrency guard for the external Developer API.
 *
 * Protects upstream OAuth account pools (Antigravity, Codex) and static API key pools from
 * runaway scripts or sudden traffic bursts while honoring each key's configured `rpmLimit`.
 */

export const DEFAULT_EXTERNAL_KEY_RPM_LIMIT = 60
export const DEFAULT_EXTERNAL_KEY_MAX_CONCURRENCY = 8
const WINDOW_MS = 60_000
const MAX_TRACKED_KEYS = 10_000

export interface RateLimiterOptions {
  defaultRpmLimit?: number
  defaultMaxConcurrency?: number
  now?: () => number
}

export type AcquireResult =
  | { allowed: true; release: () => void }
  | {
      allowed: false
      reason: 'rpm_exceeded' | 'concurrency_exceeded'
      retryAfterSec: number
      limit: number
    }

interface KeyBucket {
  timestamps: number[]
  inflight: number
  lastAccess: number
}

export class ExternalGatewayRateLimiter {
  private readonly defaultRpmLimit: number
  private readonly defaultMaxConcurrency: number
  private readonly now: () => number
  private readonly buckets = new Map<string, KeyBucket>()

  constructor(opts: RateLimiterOptions = {}) {
    this.defaultRpmLimit = Math.max(1, opts.defaultRpmLimit ?? DEFAULT_EXTERNAL_KEY_RPM_LIMIT)
    this.defaultMaxConcurrency = Math.max(
      1,
      opts.defaultMaxConcurrency ?? DEFAULT_EXTERNAL_KEY_MAX_CONCURRENCY,
    )
    this.now = opts.now ?? (() => Date.now())
  }

  tryAcquire(
    keyId: bigint | string,
    opts?: { rpmLimit?: number | null; maxConcurrency?: number | null },
  ): AcquireResult {
    const id = typeof keyId === 'bigint' ? keyId.toString() : keyId
    const now = this.now()
    const cutoff = now - WINDOW_MS
    const rpmCap =
      opts?.rpmLimit !== undefined && opts.rpmLimit !== null && opts.rpmLimit > 0
        ? Math.floor(opts.rpmLimit)
        : this.defaultRpmLimit
    const concurrencyCap =
      opts?.maxConcurrency !== undefined && opts.maxConcurrency !== null && opts.maxConcurrency > 0
        ? Math.floor(opts.maxConcurrency)
        : this.defaultMaxConcurrency

    let bucket = this.buckets.get(id)
    if (!bucket) {
      this.evictIfFull(cutoff)
      bucket = { timestamps: [], inflight: 0, lastAccess: now }
      this.buckets.set(id, bucket)
    } else {
      // Refresh LRU insertion order
      this.buckets.delete(id)
      this.buckets.set(id, bucket)
    }

    // Prune expired timestamps outside the 60s sliding window
    if (bucket.timestamps.length > 0 && bucket.timestamps[0]! <= cutoff) {
      let firstValid = 0
      while (firstValid < bucket.timestamps.length && bucket.timestamps[firstValid]! <= cutoff) {
        firstValid++
      }
      bucket.timestamps.splice(0, firstValid)
    }

    bucket.lastAccess = now

    if (bucket.inflight >= concurrencyCap) {
      return {
        allowed: false,
        reason: 'concurrency_exceeded',
        retryAfterSec: 1,
        limit: concurrencyCap,
      }
    }

    if (bucket.timestamps.length >= rpmCap) {
      const oldest = bucket.timestamps[0]!
      const waitMs = Math.max(1_000, oldest + WINDOW_MS - now)
      return {
        allowed: false,
        reason: 'rpm_exceeded',
        retryAfterSec: Math.ceil(waitMs / 1_000),
        limit: rpmCap,
      }
    }

    bucket.timestamps.push(now)
    bucket.inflight += 1

    let released = false
    const release = (): void => {
      if (released) return
      released = true
      bucket!.inflight = Math.max(0, bucket!.inflight - 1)
      if (bucket!.inflight === 0 && bucket!.timestamps.length === 0) {
        this.buckets.delete(id)
      }
    }

    return { allowed: true, release }
  }

  /** Inspection helper for tests/diagnostics. */
  getInflight(keyId: bigint | string): number {
    const id = typeof keyId === 'bigint' ? keyId.toString() : keyId
    return this.buckets.get(id)?.inflight ?? 0
  }

  private evictIfFull(cutoff: number): void {
    if (this.buckets.size < MAX_TRACKED_KEYS) return
    for (const [k, b] of this.buckets) {
      if (b.inflight === 0 && b.lastAccess <= cutoff) {
        this.buckets.delete(k)
        if (this.buckets.size < MAX_TRACKED_KEYS) return
      }
    }
    const oldestKey = this.buckets.keys().next().value as string | undefined
    if (oldestKey !== undefined) {
      const b = this.buckets.get(oldestKey)
      if (b && b.inflight === 0) {
        this.buckets.delete(oldestKey)
      }
    }
  }
}
