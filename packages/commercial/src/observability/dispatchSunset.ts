/**
 * OCP-02 lifecycle telemetry shared by dispatch writers and the system evaluation
 * reader. The reader does not initialize the dispatch kernel or any PG stores.
 */
export interface OcpProcessHookStats {
  readonly attempted: number
  readonly succeeded: number
  readonly failed: number
}

export const LEGACY_DISPATCH_SUNSET_CONTRACT = Object.freeze({
  schemaVersion: 1 as const,
  legacySurface: 'turn_dispatches',
  replacementAuthority: 'ocp_agent_processes + ocp_step_journal',
  expiresAfter: '2027-01-17',
  dualWriteMode: 'shadow_authoritative' as const,
  owner: 'commercial-dispatch',
})

export interface LegacyDispatchSunsetStatus {
  readonly contract: typeof LEGACY_DISPATCH_SUNSET_CONTRACT
  readonly expired: boolean
  readonly daysRemaining: number
  readonly hookStats: OcpProcessHookStats
  readonly parityOk: boolean
}

const hookStats = { attempted: 0, succeeded: 0, failed: 0 }

export function recordOcpHookEvent(event: keyof OcpProcessHookStats): void {
  hookStats[event] += 1
}

export function resetOcpHookStatsForTest(): void {
  hookStats.attempted = 0
  hookStats.succeeded = 0
  hookStats.failed = 0
}

export function getOcpProcessHookStats(): OcpProcessHookStats {
  return { ...hookStats }
}

const SUNSET_DAY_MS = 86_400_000

export function getLegacyDispatchSunsetStatus(nowIso?: string): LegacyDispatchSunsetStatus {
  const nowMs = nowIso === undefined ? Date.now() : Date.parse(nowIso)
  if (!Number.isFinite(nowMs)) {
    throw new RangeError(`Invalid nowIso timestamp: ${String(nowIso)}`)
  }
  const todayUtcMs = Date.parse(`${new Date(nowMs).toISOString().slice(0, 10)}T00:00:00.000Z`)
  const expiresAfterMs = Date.parse(`${LEGACY_DISPATCH_SUNSET_CONTRACT.expiresAfter}T00:00:00.000Z`)
  const diffDays = Math.round((expiresAfterMs - todayUtcMs) / SUNSET_DAY_MS)
  const currentStats = getOcpProcessHookStats()
  return {
    contract: LEGACY_DISPATCH_SUNSET_CONTRACT,
    expired: diffDays < 0,
    daysRemaining: Math.max(0, diffDays),
    hookStats: currentStats,
    parityOk: currentStats.failed === 0,
  }
}
