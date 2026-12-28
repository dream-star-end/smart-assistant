/** Preserve the account policy API; providers classify the HTTP result
 * without loading any pool, credentials or dispatch machinery. */
import type { PoolOutcome } from '../../types/poolOutcome.js'
export {
  type CooldownReason,
  type PoolOutcome,
  type PoolOutcomeKind,
  parseRetryAfterMs,
  parseResetAt,
  QUOTA_RESET_THRESHOLD_MS,
  classifyHttpOutcome,
} from '../../types/poolOutcome.js'

// ── attaching an outcome to an error so finalize/release can read it ──────────

const OUTCOME = Symbol.for('openclaude.poolOutcome')

/** Tag an error with the pool outcome that caused it (returns the same error). */
export function attachPoolOutcome<E>(err: E, outcome: PoolOutcome): E {
  if (err !== null && typeof err === 'object') {
    Object.defineProperty(err, OUTCOME, { value: outcome, enumerable: false, configurable: true })
  }
  return err
}

export function readPoolOutcome(err: unknown): PoolOutcome | null {
  if (err === null || typeof err !== 'object') return null
  const v = (err as Record<symbol, unknown>)[OUTCOME]
  return v !== null && typeof v === 'object' && typeof (v as { kind?: unknown }).kind === 'string'
    ? (v as PoolOutcome)
    : null
}

/** Short, credential-free label for last_error / pool_events. */
export function outcomeLabel(o: PoolOutcome): string {
  switch (o.kind) {
    case 'success':
      return 'success'
    case 'rate_limited':
      return o.retryAfterMs != null
        ? `rate_limited:${Math.round(o.retryAfterMs / 1000)}s`
        : 'rate_limited'
    case 'quota_exhausted':
      return o.resetAt ? `quota_exhausted:${o.resetAt.toISOString()}` : 'quota_exhausted'
    default:
      return o.detail ? `${o.kind}:${o.detail}`.slice(0, 200) : o.kind
  }
}
