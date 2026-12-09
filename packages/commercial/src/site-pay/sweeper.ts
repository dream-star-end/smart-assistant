/**
 * OCV5-1172 — Site Payment Plan B Periodic Sweeper.
 *
 * Mirrors `payment/pendingOrdersExpirer.ts`:
 * - Default 60s interval, `runOnStart: true`, `timer.unref()` so it never blocks shutdown.
 * - Guards against overlapping ticks (`inFlight` flag) so slow AI patrol / provider calls never pile up.
 * - Exposes `stop()` and `runNow()` for clean shutdown & unit testing.
 */

import type { SitePayService } from './service.js'
import type { SitePaySweeperTickResult } from './types.js'

export const SITE_PAY_SWEEPER_DEFAULT_INTERVAL_MS = 60_000
export const SITE_PAY_SWEEPER_MIN_INTERVAL_MS = 1_000

const EMPTY_TICK: SitePaySweeperTickResult = {
  expiredOrders: 0,
  maturedOrders: 0,
  patrolledSites: 0,
  reconciledRefunds: 0,
  retriedL1Orders: 0,
  retriedReReviews: 0,
}

export interface SitePaySweeperHandle {
  stop(): void
  runNow(): Promise<SitePaySweeperTickResult>
}

export interface SitePaySweeperOptions {
  intervalMs?: number
  runOnStart?: boolean
  onError?: (err: unknown) => void
  tickFn?: () => Promise<SitePaySweeperTickResult>
}

function defaultOnError(err: unknown): void {
  // eslint-disable-next-line no-console
  console.warn('[sitePaySweeper] tick failed:', err)
}

export function startSitePaySweeper(
  service: Pick<SitePayService, 'runSweeperTick'>,
  opts: SitePaySweeperOptions = {},
): SitePaySweeperHandle {
  const interval = Math.max(
    SITE_PAY_SWEEPER_MIN_INTERVAL_MS,
    opts.intervalMs ?? SITE_PAY_SWEEPER_DEFAULT_INTERVAL_MS,
  )
  const onError = opts.onError ?? defaultOnError
  const tickFn = opts.tickFn ?? (() => service.runSweeperTick())
  const runOnStart = opts.runOnStart ?? true
  let stopped = false
  let inFlight = false

  async function runOneTick(): Promise<SitePaySweeperTickResult> {
    if (inFlight) {
      return { ...EMPTY_TICK }
    }
    inFlight = true
    try {
      return await tickFn()
    } catch (err) {
      onError(err)
      return { ...EMPTY_TICK }
    } finally {
      inFlight = false
    }
  }

  const timer = setInterval(() => {
    if (stopped) return
    void runOneTick()
  }, interval)
  if (typeof timer.unref === 'function') timer.unref()

  if (runOnStart) {
    void runOneTick()
  }

  return {
    stop() {
      stopped = true
      clearInterval(timer)
    },
    runNow: runOneTick,
  }
}
