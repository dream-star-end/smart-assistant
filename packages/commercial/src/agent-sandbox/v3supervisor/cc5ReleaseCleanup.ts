/**
 * Post-Docker-cleanup asynchronous CC5 remote release settlement & bounded retry (OCV5-1050).
 *
 * Once the local/remote Docker container has been confirmed removed (or 404 gone),
 * an unproved or slow `cc5.release` RPC MUST NOT throw `PartialV3Cleanup` and block
 * `v3ensureRunning` from provisioning a fresh container. Instead, we allow a short
 * bounded inline wait and hand off any failed or still-pending release to observable,
 * deduplicated, `.unref()`'d background retries.
 *
 * Layer: app-container (L4). Zero `process.env`, zero `syncIo`, zero dynamic SQL,
 * all functions <= 85L, CC <= 16, maxNesting <= 4.
 */
import { beginCc5Release } from "./provisionContainerSaga.js"
import { supervisorLog, type V3SupervisorDeps } from "./types.js"

export const CC5_RELEASE_INLINE_WAIT_MS = 2_000
export const CC5_BACKGROUND_RETRY_DELAYS_MS: readonly number[] = [2_000, 5_000, 10_000]
const MAX_ACTIVE_BACKGROUND_CC5_RELEASES = 1_024

interface BackgroundRetryEntry {
  timer: ReturnType<typeof setTimeout> | null
  cancelled: boolean
}

let inlineWaitMs = CC5_RELEASE_INLINE_WAIT_MS
let retryDelaysMs: readonly number[] = CC5_BACKGROUND_RETRY_DELAYS_MS
const activeBackgroundReleases = new Map<number, BackgroundRetryEntry>()

export type Cc5ReleaseSettlement =
  | "skipped"
  | "released"
  | "background_retry_scheduled"
  | "detached_pending"

function errorMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err)
}

function clearBackgroundEntry(containerId: number, expected?: BackgroundRetryEntry): void {
  const existing = activeBackgroundReleases.get(containerId)
  if (!existing) return
  if (expected && existing !== expected) return
  existing.cancelled = true
  if (existing.timer !== null) {
    clearTimeout(existing.timer)
    existing.timer = null
  }
  activeBackgroundReleases.delete(containerId)
}

function scheduleBackgroundCc5ReleaseRetry(
  deps: V3SupervisorDeps,
  containerId: number,
  dockerId: string | undefined,
): void {
  if (!deps.cc5 || activeBackgroundReleases.has(containerId)) return
  const delays = retryDelaysMs
  if (delays.length === 0) {
    supervisorLog.error(
      "[v3supervisor] cc5 background release retries disabled; own operation retained",
      { containerId, dockerContainerId: dockerId ?? null },
    )
    return
  }
  if (activeBackgroundReleases.size >= MAX_ACTIVE_BACKGROUND_CC5_RELEASES) {
    const oldestKey = activeBackgroundReleases.keys().next().value as number | undefined
    if (oldestKey !== undefined) clearBackgroundEntry(oldestKey)
  }
  const entry: BackgroundRetryEntry = { timer: null, cancelled: false }
  activeBackgroundReleases.set(containerId, entry)

  const scheduleAttempt = (attemptIndex: number): void => {
    if (entry.cancelled || activeBackgroundReleases.get(containerId) !== entry) return
    const delayMs = delays[attemptIndex] ?? delays[delays.length - 1] ?? 2_000
    const timer = setTimeout(() => {
      entry.timer = null
      void runAttempt(attemptIndex)
    }, delayMs)
    timer.unref()
    entry.timer = timer
  }

  const runAttempt = async (attemptIndex: number): Promise<void> => {
    if (entry.cancelled || activeBackgroundReleases.get(containerId) !== entry) return
    try {
      await beginCc5Release(deps, containerId, dockerId)
      clearBackgroundEntry(containerId, entry)
      supervisorLog.info("[v3supervisor] cc5 background release retry succeeded", {
        containerId,
        dockerContainerId: dockerId ?? null,
        attempt: attemptIndex + 1,
      })
    } catch (err) {
      if (entry.cancelled || activeBackgroundReleases.get(containerId) !== entry) return
      const nextAttempt = attemptIndex + 1
      if (nextAttempt < delays.length) {
        supervisorLog.warn("[v3supervisor] cc5 background release retry failed; will retry", {
          containerId,
          dockerContainerId: dockerId ?? null,
          attempt: attemptIndex + 1,
          maxAttempts: delays.length,
          nextDelayMs: delays[nextAttempt],
          err: errorMessage(err),
        })
        scheduleAttempt(nextAttempt)
        return
      }
      clearBackgroundEntry(containerId, entry)
      supervisorLog.error(
        "[v3supervisor] cc5 background release retries exhausted; own operation retained",
        {
          containerId,
          dockerContainerId: dockerId ?? null,
          attempts: delays.length,
          err: errorMessage(err),
        },
      )
    }
  }

  scheduleAttempt(0)
}

/**
 * Settle an already-started `cc5.release` promise after Docker teardown finishes.
 * Never throws; any failure or timeout is logged and handed off to bounded background retry.
 */
export async function settleCc5ReleaseAfterDockerCleanup(
  deps: V3SupervisorDeps,
  containerId: number,
  dockerId: string | undefined,
  inFlightRelease: Promise<void>,
): Promise<Cc5ReleaseSettlement> {
  if (!deps.cc5) return "skipped"
  const waitMs = inlineWaitMs
  const PENDING = Symbol("cc5_release_pending")
  let timer: ReturnType<typeof setTimeout> | null = null
  const outcome = await Promise.race([
    inFlightRelease.then(
      () => ({ kind: "ok" as const }),
      (err: unknown) => ({ kind: "err" as const, err }),
    ),
    new Promise<{ kind: typeof PENDING }>((resolve) => {
      timer = setTimeout(() => resolve({ kind: PENDING }), waitMs)
    }),
  ]).finally(() => {
    if (timer !== null) {
      clearTimeout(timer)
      timer = null
    }
  })

  if (outcome.kind === "ok") {
    clearBackgroundEntry(containerId)
    return "released"
  }
  if (outcome.kind === "err") {
    supervisorLog.warn(
      "[v3supervisor] cc5 remote exit unproved after docker cleanup; scheduling background retry",
      {
        containerId,
        dockerContainerId: dockerId ?? null,
        err: errorMessage(outcome.err),
        retryDelaysMs,
      },
    )
    scheduleBackgroundCc5ReleaseRetry(deps, containerId, dockerId)
    return "background_retry_scheduled"
  }

  supervisorLog.warn(
    "[v3supervisor] cc5 release still pending after docker cleanup; detaching to background",
    { containerId, dockerContainerId: dockerId ?? null, waitMs },
  )
  void inFlightRelease.then(
    () => {
      clearBackgroundEntry(containerId)
      supervisorLog.info("[v3supervisor] cc5 detached background release succeeded", {
        containerId,
        dockerContainerId: dockerId ?? null,
      })
    },
    (err: unknown) => {
      supervisorLog.warn(
        "[v3supervisor] cc5 detached background release failed; scheduling retry",
        {
          containerId,
          dockerContainerId: dockerId ?? null,
          err: errorMessage(err),
          retryDelaysMs,
        },
      )
      scheduleBackgroundCc5ReleaseRetry(deps, containerId, dockerId)
    },
  )
  return "detached_pending"
}

export function _setCc5ReleaseCleanupTimingForTest(
  opts: { inlineWaitMs?: number; retryDelaysMs?: readonly number[] } | null,
): void {
  if (opts === null) {
    inlineWaitMs = CC5_RELEASE_INLINE_WAIT_MS
    retryDelaysMs = CC5_BACKGROUND_RETRY_DELAYS_MS
    return
  }
  if (opts.inlineWaitMs !== undefined) inlineWaitMs = Math.max(0, Math.trunc(opts.inlineWaitMs))
  if (opts.retryDelaysMs !== undefined) retryDelaysMs = [...opts.retryDelaysMs]
}

export function _resetCc5ReleaseCleanupForTest(): void {
  for (const containerId of [...activeBackgroundReleases.keys()]) {
    clearBackgroundEntry(containerId)
  }
  inlineWaitMs = CC5_RELEASE_INLINE_WAIT_MS
  retryDelaysMs = CC5_BACKGROUND_RETRY_DELAYS_MS
}

export function _activeBackgroundCc5ReleaseCountForTest(): number {
  return activeBackgroundReleases.size
}
