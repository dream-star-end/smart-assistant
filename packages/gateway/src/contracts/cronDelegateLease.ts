import type { DelegateJobState } from '@openclaude/protocol'

/**
 * Max callback_epoch (inclusive) allowed when master rejects a callback
 * clientMessageId as terminal `previously_failed` (OCV5-73). Epoch starts at 1,
 * so cap=5 allows up to 4 epoch bumps (epochs 1..5) with exponential backoff
 * before abandoning permanent failures.
 */
export const NOTIFY_MAX_CALLBACK_EPOCH = 5

export const DELEGATE_LEASE_HEARTBEAT_MS = 15_000

export class CronDelegateClaimDeniedError extends Error {
  readonly code = 'DELEGATE_CLAIM_DENIED'
  constructor(
    readonly reason: 'terminal' | 'not_claimable',
    readonly state?: DelegateJobState,
  ) {
    super(`cron delegate claim denied: ${reason}${state ? ` (${state})` : ''}`)
    this.name = 'CronDelegateClaimDeniedError'
  }
}

export function isCronDelegateClaimDenied(err: unknown): err is CronDelegateClaimDeniedError {
  return (
    err instanceof CronDelegateClaimDeniedError ||
    (typeof err === 'object' &&
      err !== null &&
      (err as { code?: string }).code === 'DELEGATE_CLAIM_DENIED')
  )
}
