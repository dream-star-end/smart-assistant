import type { RuntimeConfigWirePayload } from './configContracts.js'
import { EXPERIENCE_RUNTIME_KEYS } from './experienceBudgets.js'
import { EXPERIENCE_DEFAULTS } from './experienceDefaults.js'
import { EXPERIENCE_POLICY, resolveExperienceValue } from './experiencePolicy.js'

// Optional, diagnostic-only request header. No identity, paths, descriptions, arbitrary
// settings, or caller timestamps. Neither the projection nor its ETag depend on this.
export const EXPERIENCE_BUDGET_WIRE = {
  header: 'x-openclaude-budget-observation',
  acceptHeader: 'x-openclaude-accept-budget-observation',
  version: 'v1',
  maxBytes: 2048,
  freshnessMs: 90_000, // five full polls at the maximum default jitter (18s)
  maxObservers: 256, // per-process, admin-only cache; no durable tenant history
} as const

export type ExperienceBudgetReport = {
  readonly epoch: string
  readonly revision: string
  readonly values: Readonly<Record<string, number>>
}

const codeValues = Object.values(EXPERIENCE_DEFAULTS).filter(item => item.scope === 'gateway')
const policies = Object.values(EXPERIENCE_POLICY)
const allowedIds = new Set<string>([
  ...codeValues.map(item => item.id),
  ...policies.map(item => item.id),
  ...Object.keys(EXPERIENCE_RUNTIME_KEYS),
])

function validStamp(epoch: string, revision: string): boolean {
  return /^(?:0|[1-9]\d{0,18})$/.test(epoch) && /^[a-f0-9]{16}$/.test(revision)
}

/** The previous committed snapshot, not the new values being requested. */
export function encodeExperienceBudgetReport(snapshot: RuntimeConfigWirePayload): string | null {
  const { config_epoch: epoch, revision, runtime } = snapshot
  if (!validStamp(epoch, revision)) return null
  const parts = [EXPERIENCE_BUDGET_WIRE.version, epoch, revision]
  for (const { id, value } of codeValues) parts.push(`${id}=${value}`)
  for (const policy of policies) {
    const value = resolveExperienceValue(policy, runtime[policy.wireKey])
    parts.push(`${policy.id}=${value}`)
  }
  const maxConcurrent = runtime[EXPERIENCE_RUNTIME_KEYS.delegate_max_concurrent]
  for (const [id, key] of Object.entries(EXPERIENCE_RUNTIME_KEYS)) {
    const value = runtime[key]
    if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 0) continue
    if (key === EXPERIENCE_RUNTIME_KEYS.delegate_review_reserved_slots) {
      if (typeof maxConcurrent !== 'number' || !Number.isSafeInteger(maxConcurrent) || maxConcurrent < 1) continue
      parts.push(`${id}=${Math.min(value, maxConcurrent - 1)}`)
    } else {
      if (value === 0 && key !== EXPERIENCE_RUNTIME_KEYS.delegate_queue_wait_ms) continue
      parts.push(`${id}=${value}`)
    }
  }
  const report = parts.join(';')
  return report.length <= EXPERIENCE_BUDGET_WIRE.maxBytes && /^[a-z0-9_.;=]+$/.test(report) ? report : null
}

/** Read-only observations may differ across releases. Reject malformed, duplicate or
 * non-allowlisted fields; never clamp a different version's value to today's default. */
export function parseExperienceBudgetReport(raw: unknown): ExperienceBudgetReport | null {
  if (typeof raw !== 'string' || raw.length > EXPERIENCE_BUDGET_WIRE.maxBytes) return null
  const [version, epoch, revision, ...fields] = raw.split(';')
  if (version !== EXPERIENCE_BUDGET_WIRE.version || !epoch || !revision || !validStamp(epoch, revision)) return null
  if (!fields.length || fields.length > allowedIds.size) return null
  const values: Record<string, number> = {}
  for (const field of fields) {
    const split = field.indexOf('=')
    const id = field.slice(0, split)
    const text = field.slice(split + 1)
    if (split <= 0 || !allowedIds.has(id) || Object.hasOwn(values, id)) return null
    if (!/^(?:0|[1-9]\d{0,15})$/.test(text) || !Number.isSafeInteger(Number(text))) return null
    values[id] = Number(text)
  }
  return { epoch, revision, values: Object.freeze(values) }
}
