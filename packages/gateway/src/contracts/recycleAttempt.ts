/**
 * Planned v5 runtime recycle drain & two-phase permanent retire latch.
 *
 * Phase 1 (`prepare`, default): arms bounded TTL admission gates and verifies no
 * active ingress, session turn, durable inbox turn, or running delegate job exists.
 * Responds `{ ok: true, drainTtlMs, supportsRetire: true }` when `ownerToken` is set.
 *
 * An image handoff that rolled back before marking its writer can undo
 * its own live prepare via `cancel`; this is never an inverse of retire.
 *
 * Phase 2 (`retire`, `mode === 'retire'`): once Master has persisted `update_required = true`
 * for the container generation, the matching `ownerToken` latches gateway ingress,
 * `SessionManager` autonomous/direct submits (Cron, external turns), and `DelegateJobStore`
 * dispatch permanently (`Number.MAX_SAFE_INTEGER`) before Master issues irreversible `docker stop`.
 */

export interface RuntimeRecycleDrainDeps {
  ttlMs: number
  now: () => number
  armGatewayDrain: (until: number) => void
  isGatewayDrainActive: (now: number) => boolean
  releaseGatewayDrain: () => void
  retireGatewayDrain?: () => void
  isRetired?: () => boolean
  armSessionDrain: (ttlMs: number) => { accepted: boolean; activeTurns: number }
  isSessionDrainActive: (now: number) => boolean
  releaseSessionDrain: () => void
  retireSessionDrain?: () => { accepted: boolean; activeTurns: number }
  activeIngress: () => number
  countDurableRunning: () => Promise<number>
  /**
   * Stage 3: running durable delegate jobs. Absent = flag-off (do not count).
   * `paused_for_cutover` is not running and must not block drain.
   */
  countRunningDelegateJobs?: () => Promise<number> | number
  /**
   * Synchronous ACK-time snapshot. Used after every await so a queued job
   * cannot sneak `queued→running` between count and 200.
   */
  peekRunningDelegateJobs?: () => number
  /**
   * Generation-owned freeze of `claimQueued`. Flag-off omits both freeze/thaw.
   * Pass `expiresAt` (absolute ms) so an accepted drain cannot freeze dispatch
   * forever if recycle never happens; Phase 2 `retire` passes `Number.MAX_SAFE_INTEGER`.
   */
  freezeDelegateDispatch?: (holder: string, expiresAt?: number) => void
  thawDelegateDispatch?: (holder: string) => void
}

export type RuntimeRecycleDrainDecision =
  | {
      ok: true
      status: 200
      drainTtlMs: number
      freezeHolder?: string
      supportsRetire?: true
      supportsCancel?: true
      cancelled?: true
      retired?: true
      renewed?: boolean
    }
  | {
      ok: false
      status: 409 | 503
      reason:
        | 'active_turn'
        | 'drain_in_progress'
        | 'drain_state_unavailable'
        | 'drain_fence_expired'
      activeIngress?: number
      activeTurns?: number
      durableRunning?: number
      runningDelegateJobs?: number
    }

export async function attemptRuntimeRecycleDrain(
  deps: RuntimeRecycleDrainDeps,
): Promise<RuntimeRecycleDrainDecision> {
  const holder = deps.freezeDelegateDispatch ? `drain:${deps.now()}` : undefined
  const thaw = (): void => {
    if (holder) deps.thawDelegateDispatch?.(holder)
  }
  const release = (): void => {
    deps.releaseGatewayDrain()
    deps.releaseSessionDrain()
  }
  const fail = (decision: Extract<RuntimeRecycleDrainDecision, { ok: false }>): RuntimeRecycleDrainDecision => {
    thaw()
    release()
    return decision
  }

  try {
    if (holder) deps.freezeDelegateDispatch!(holder)

    deps.armGatewayDrain(deps.now() + deps.ttlMs)
    const sessionDrain = deps.armSessionDrain(deps.ttlMs)
    const initialIngress = deps.activeIngress()
    if (!sessionDrain.accepted || initialIngress > 0) {
      return fail({
        ok: false,
        status: 409,
        reason: 'active_turn',
        activeIngress: initialIngress,
        activeTurns: sessionDrain.activeTurns,
      })
    }

    let durableRunning: number
    try {
      durableRunning = await deps.countDurableRunning()
    } catch {
      return fail({ ok: false, status: 503, reason: 'drain_state_unavailable' })
    }

    let runningDelegateJobs = 0
    if (deps.countRunningDelegateJobs) {
      try {
        runningDelegateJobs = await deps.countRunningDelegateJobs()
      } catch {
        return fail({ ok: false, status: 503, reason: 'drain_state_unavailable' })
      }
    }

    if (deps.peekRunningDelegateJobs) {
      runningDelegateJobs = deps.peekRunningDelegateJobs()
    }
    const activeIngress = deps.activeIngress()
    if (activeIngress > 0 || durableRunning > 0 || runningDelegateJobs > 0) {
      return fail({
        ok: false,
        status: 409,
        reason: 'active_turn',
        activeIngress,
        activeTurns: sessionDrain.activeTurns,
        durableRunning: durableRunning + runningDelegateJobs,
        ...(deps.countRunningDelegateJobs || deps.peekRunningDelegateJobs
          ? { runningDelegateJobs }
          : {}),
      })
    }

    const finalNow = deps.now()
    if (!deps.isGatewayDrainActive(finalNow) || !deps.isSessionDrainActive(finalNow)) {
      return fail({ ok: false, status: 503, reason: 'drain_fence_expired' })
    }

    if (holder) deps.freezeDelegateDispatch!(holder, finalNow + deps.ttlMs)

    return {
      ok: true,
      status: 200,
      drainTtlMs: deps.ttlMs,
      ...(holder ? { freezeHolder: holder } : {}),
    }
  } catch (err) {
    thaw()
    release()
    throw err
  }
}
