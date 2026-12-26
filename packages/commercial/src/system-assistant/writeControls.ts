/**
 * Independent safety switches & domain/operation-level write circuit breakers (P0 v2.1 §7.3).
 *
 * Security invariant:
 * - Write blocking applies ONLY to write initiation/approval paths (`prepare`, `apply`, `challenge`, `confirm`).
 * - Read, lookup, denial, and reconciliation channels (`catalog`, `read`, `result`, `lookup-by-key`, `deny`,
 *   `rescueBinding`, `reconcile`) MUST NEVER be blocked by write controls.
 */
import { systemActionWriteSettings } from '../configRegistry/systemActionSettings.js'
import { SystemOperationRejected } from './operations.js'

export interface SystemActionWriteControls {
  readonly pgProposalsEnabled: boolean
  readonly pgDarkPathOps: ReadonlySet<string>
  readonly globalWriteKillSwitch: boolean
  readonly disabledDomains: ReadonlySet<string>
  readonly disabledOperations: ReadonlySet<string>
}

export const DEFAULT_SYSTEM_ACTION_WRITE_CONTROLS: SystemActionWriteControls = Object.freeze({
  pgProposalsEnabled: false,
  pgDarkPathOps: Object.freeze(new Set<string>()) as ReadonlySet<string>,
  globalWriteKillSwitch: false,
  disabledDomains: Object.freeze(new Set<string>()) as ReadonlySet<string>,
  disabledOperations: Object.freeze(new Set<string>()) as ReadonlySet<string>,
})

function parseBoolFlag(raw: string | undefined): boolean {
  if (typeof raw !== 'string') return false
  const normalized = raw.trim().toLowerCase()
  return normalized === '1' || normalized === 'true'
}

function parseNormalizedCsvSet(raw: string | undefined): ReadonlySet<string> {
  if (typeof raw !== 'string' || raw.trim().length === 0) {
    return Object.freeze(new Set<string>()) as ReadonlySet<string>
  }
  const set = new Set<string>()
  for (const part of raw.split(',')) {
    const item = part.trim().toLowerCase()
    if (item.length > 0) set.add(item)
  }
  return Object.freeze(set) as ReadonlySet<string>
}

function setContainsIgnoreCase(set: ReadonlySet<string>, candidate: string): boolean {
  if (set.size === 0) return false
  const trimmed = candidate.trim()
  if (trimmed.length === 0) return false
  if (set.has(trimmed)) return true
  const lower = trimmed.toLowerCase()
  if (set.has(lower)) return true
  for (const entry of set) {
    if (entry.trim().toLowerCase() === lower) return true
  }
  return false
}

export function resolveSystemActionWriteControls(
  env?: NodeJS.ProcessEnv,
): SystemActionWriteControls {
  const settings = systemActionWriteSettings(env)
  return Object.freeze({
    pgProposalsEnabled: parseBoolFlag(settings.pgProposals),
    pgDarkPathOps: parseNormalizedCsvSet(settings.pgDarkOps),
    globalWriteKillSwitch: parseBoolFlag(settings.killSwitch),
    disabledDomains: parseNormalizedCsvSet(settings.disabledDomains),
    disabledOperations: parseNormalizedCsvSet(settings.disabledOps),
  })
}

export function isWriteBlockedByControls(
  controls: SystemActionWriteControls,
  operationId: string,
  topic?: string | null,
): { blocked: true; reason: string } | { blocked: false } {
  if (controls.globalWriteKillSwitch) {
    return { blocked: true, reason: 'global_write_kill_switch' }
  }
  const normalizedOp = typeof operationId === 'string' ? operationId.trim().toLowerCase() : ''
  if (normalizedOp && setContainsIgnoreCase(controls.disabledOperations, normalizedOp)) {
    return { blocked: true, reason: `operation_disabled:${normalizedOp}` }
  }
  const normalizedTopic = typeof topic === 'string' ? topic.trim().toLowerCase() : ''
  if (normalizedTopic && setContainsIgnoreCase(controls.disabledDomains, normalizedTopic)) {
    return { blocked: true, reason: `domain_disabled:${normalizedTopic}` }
  }
  const opPrefix = normalizedOp.split('.')[0] ?? ''
  if (opPrefix && setContainsIgnoreCase(controls.disabledDomains, opPrefix)) {
    return { blocked: true, reason: `domain_disabled:${opPrefix}` }
  }
  return { blocked: false }
}

/**
 * Fail-closed guard for write paths (`prepare` / `apply` / `challenge` / `confirm`).
 * Never invoke on `catalog` / `read` / `result` / `lookup-by-key` / `deny` / `reconcile`.
 */
export function assertWriteAllowedByControls(
  controls: SystemActionWriteControls,
  operationId: string,
  topic?: string | null,
): void {
  const verdict = isWriteBlockedByControls(controls, operationId, topic)
  if (verdict.blocked) {
    throw new SystemOperationRejected('UNAVAILABLE')
  }
}

export function shouldUsePgProposalAuthority(
  controls: SystemActionWriteControls,
  operationId: string,
): boolean {
  if (controls.pgProposalsEnabled) return true
  const normalizedOp = typeof operationId === 'string' ? operationId.trim().toLowerCase() : ''
  return Boolean(normalizedOp && setContainsIgnoreCase(controls.pgDarkPathOps, normalizedOp))
}
