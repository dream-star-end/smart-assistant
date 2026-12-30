import { sha256HexUtf8 } from '../crypto/digest.js'

// Diagnostics only. A client classification is not an entitlement, and an
// upstream amount is not necessarily a debit against a subscription allowance.
function record(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

/** Project only fixed labels; never retain arbitrary thread sources, IDs or metadata. */
export function codexSampleHint(raw: unknown): string {
  if (raw === undefined) return 'absent'
  if (typeof raw !== 'string' || raw.length > 8192) return 'invalid'
  try {
    const parsed: unknown = JSON.parse(raw)
    if (!record(parsed)) return 'invalid'
    const source = parsed.thread_source
    const trigger = parsed.turn_trigger
    if (source === 'composer_predictions' && trigger === 'composer_predictions') return 'prediction'
    if (source === 'composer_predictions' || trigger === 'composer_predictions') return 'partial'
    return source === 'thread_sample' ? 'sample' : 'other'
  } catch {
    return 'invalid'
  }
}

function amountFields(metadata: unknown): Record<string, string> {
  if (metadata === undefined) return { usageAmountState: 'missing' }
  if (metadata === null) return { usageAmountState: 'null' }
  if (!record(metadata)) return { usageAmountState: 'invalid' }
  const { amount, unit } = metadata
  if (amount === undefined) return { usageAmountState: 'missing' }
  if (amount === null) return { usageAmountState: 'null' }
  // Preserve the exact decimal string, including explicit zero and trailing
  // digits. Never log an arbitrary string, object, or unrecognised unit.
  if (typeof amount !== 'string' || !/^-?\d{1,12}(?:\.\d{1,40})?$/.test(amount)) {
    return { usageAmountState: 'invalid' }
  }
  return {
    usageAmountState: /[1-9]/.test(amount) ? 'value' : 'zero',
    usageAmount: amount,
    usageAmountUnit: unit === 'usd' || unit === 'credits' || unit === 'credit' ? unit : 'unknown',
  }
}

/** Never infer monetary fields from a tail scan, user-generated content or a
 * partial frame. Keep this hash independent of the native settlement proof. */
export function codexObservedUsage(type: unknown, response: unknown): Record<string, string | number | null> {
  if (!record(response) || typeof type !== 'string' ||
      !/^response\.(?:completed|incomplete|failed|cancelled)$/.test(type)) {
    return { usageAmountState: 'unobserved' }
  }
  try {
    const id = response.id
    const units = record(response.usage) ? response.usage.codex_rollout_budget_units : undefined
    return {
      ...amountFields(response.usage_metadata),
      usageTerminal: type.slice('response.'.length),
      usageResponseHash: typeof id === 'string' && /^resp_[A-Za-z0-9_-]{1,192}$/.test(id)
        ? sha256HexUtf8('codex-meter:' + id) : null,
      // Provider rollout budget, not the account's weekly usage percentage.
      usageBudgetUnits: typeof units === 'number' && Number.isFinite(units) && units >= 0 ? units : null,
    }
  } catch {
    return { usageAmountState: 'unobserved' }
  }
}
