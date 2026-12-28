/** Pool inventory shared by recovery and monitoring. The alert projection
 * is deliberately aggregate-only. No recovery probe or mutation runs here. */
import type { CooldownReason } from '../account-pool/policy/outcome.js'
import type { PoolMemberKind } from '../account-pool/policy/events.js'

export interface DueProbe {
  id: string
  /** Service pool the member belongs to (e.g. 'claude', 'codex', 'deepseek'). */
  service: string
  reason: CooldownReason
}

export type ProbeResult =
  | { ok: true }
  /** The credential is still bad: escalate the backoff. */
  | { ok: false; detail: string }
  /** Could not tell (egress down, provider 5xx): re-check soon, do not escalate. */
  | { ok: false; transient: true; detail: string }

/** Row shown on the admin 服务池 page (no credential material, ever). */
export interface PoolMemberView {
  service: string
  memberKind: PoolMemberKind
  id: string
  /** 'subscription' (OAuth / session login) or 'api_key'. */
  credentialType: 'subscription' | 'api_key'
  label: string
  status: string
  disabledBy: string | null
  healthScore: number | null
  cooldownReason: CooldownReason | null
  cooldownUntil: string | null
  nextProbeAt: string | null
  lastError: string | null
  lastUsedAt: string | null
  /** Short, non-secret hints: plan, quota %, key fingerprint, egress label. */
  hints: Record<string, string | number | null>
  /**
   * Usage quota windows (subscription members whose upstream reports one), or a
   * note saying why there is none. Absent: the page derives it from the account row.
   */
  quota?: {
    windows: Array<{ label: string; usedPct: number | null; resetsAt: string | null }>
    updatedAt: string | null
    note: string | null
  }
}

export interface PoolAdapter {
  /** Stable adapter name for logs (one adapter may serve several services). */
  name: string
  memberKind: PoolMemberKind
  /** Reactivate expired plain cooldowns; returns how many were reactivated. */
  halfOpenDue(): Promise<number>
  listDueProbes(limit: number): Promise<DueProbe[]>
  probe(member: DueProbe): Promise<ProbeResult>
  applyProbeResult(member: DueProbe, result: ProbeResult): Promise<void>
  /** Members for the admin page. */
  listMembers?(): Promise<PoolMemberView[]>
}

const adapters = new Map<string, PoolAdapter>()

export function registerPoolAdapter(a: PoolAdapter): void {
  adapters.set(a.name, a)
}

export function unregisterPoolAdapter(name: string): void {
  adapters.delete(name)
}

export function listPoolAdapters(): PoolAdapter[] {
  return [...adapters.values()]
}

/** Tests only. */
export function _resetPoolRegistryForTest(): void {
  adapters.clear()
}

export interface PoolAvailability {
  service: string
  eligible: number
  active: number
  reasons: string[]
}

/** Snapshot the current set once. If any read fails, reject the entire sample
 * instead of reporting a partial recovery. Never expose account-level hints. */
export async function readPoolAvailability(): Promise<PoolAvailability[]> {
  const servicePools: PoolAvailability[] = []
  const byService = new Map<string, { eligible: number; active: number; reasons: Set<string> }>()
  for (const adapter of listPoolAdapters()) {
    if (!adapter.listMembers) continue
    for (const m of await adapter.listMembers()) {
      if ((m.status === 'disabled' && m.disabledBy === 'admin') || m.status === 'banned') continue
      const e = byService.get(m.service) ?? { eligible: 0, active: 0, reasons: new Set<string>() }
      e.eligible += 1
      if (m.status === 'active') e.active += 1
      else e.reasons.add(m.cooldownReason ?? m.status)
      byService.set(m.service, e)
    }
  }
  for (const [service, e] of [...byService].sort(([a], [b]) => a.localeCompare(b))) {
    servicePools.push({ service, eligible: e.eligible, active: e.active, reasons: [...e.reasons].sort() })
  }
  return servicePools
}
