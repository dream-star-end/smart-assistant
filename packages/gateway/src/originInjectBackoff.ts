import { sleep as kernelSleep } from '@openclaude/kernel'

export type CronOriginFireResult =
  | { kind: 'fallback' }
  | { kind: 'injected' }
  | { kind: 'retryable_failure'; code: string }
  | { kind: 'terminal_failure'; code: string }

/**
 * Master `/internal/v3/cron-origin-inject` reported proven-unexecuted
 * `previously_failed` for this `clientMessageId`; callers must bump
 * `callback_epoch` (bounded) to mint a fresh `clientMessageId`.
 */
export const ORIGIN_MESSAGE_PREVIOUSLY_FAILED_CODE = 'ORIGIN_MESSAGE_PREVIOUSLY_FAILED'

/** Shared with send_to_agent origin-inject: 12 attempts, 500ms → 5s. */
export const ORIGIN_INJECT_RETRY_BUDGET = 12
export const ORIGIN_INJECT_INITIAL_DELAY_MS = 500
export const ORIGIN_INJECT_MAX_DELAY_MS = 5_000

export function createUnrefSleep(): (ms: number) => Promise<void> {
  return (ms: number) => kernelSleep(ms, { unref: true })
}

/**
 * Bounded backoff for origin-inject. Same budget/semantics as
 * injectSendToAgentCallback: retry retryable_failure (BUSY / NO_TRANSPORT /
 * persist/dispatch), stop on injected or fallback, give up after 12 tries.
 */
export async function runBoundedOriginInjectBackoff(opts: {
  tryOnce: () => Promise<CronOriginFireResult>
  isShuttingDown?: () => boolean
  shouldAbort?: () => boolean
  sleep?: (ms: number) => Promise<void>
  onBudgetExhausted?: () => void
}): Promise<CronOriginFireResult> {
  const sleep = opts.sleep ?? createUnrefSleep()
  let delayMs = ORIGIN_INJECT_INITIAL_DELAY_MS
  for (let attemptNo = 0; attemptNo < ORIGIN_INJECT_RETRY_BUDGET; attemptNo += 1) {
    if (opts.isShuttingDown?.()) return { kind: 'fallback' }
    if (opts.shouldAbort?.()) return { kind: 'fallback' }
    const attempt = await opts.tryOnce()
    if (
      attempt.kind === 'injected' ||
      attempt.kind === 'fallback' ||
      attempt.kind === 'terminal_failure' ||
      (attempt.kind === 'retryable_failure' &&
        attempt.code === ORIGIN_MESSAGE_PREVIOUSLY_FAILED_CODE)
    ) {
      return attempt
    }
    await sleep(delayMs)
    delayMs = Math.min(delayMs * 2, ORIGIN_INJECT_MAX_DELAY_MS)
  }
  opts.onBudgetExhausted?.()
  return { kind: 'fallback' }
}
