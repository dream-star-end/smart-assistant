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

export type RuntimeRecycleDrainMode = 'prepare' | 'retire' | 'cancel'

export interface RuntimeRecycleDrainAttemptOptions {
  ownerToken?: string
  mode?: RuntimeRecycleDrainMode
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

function normalizeOwnerToken(raw: string | undefined): string | undefined {
  if (typeof raw !== 'string') return undefined
  const trimmed = raw.trim()
  return trimmed.length > 0 && trimmed.length <= 128 ? trimmed : undefined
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

interface CoordinatorEntry {
  state: 'pending' | 'accepted' | 'retired'
  freezeHolder?: string
  ownerToken?: string
}

export class RuntimeRecycleDrainCoordinator {
  private current: CoordinatorEntry | null = null

  constructor(private readonly deps: RuntimeRecycleDrainDeps) {}

  private clearAcceptedEntry(entry: CoordinatorEntry): void {
    if (entry.freezeHolder) this.deps.thawDelegateDispatch?.(entry.freezeHolder)
    this.deps.releaseGatewayDrain()
    this.deps.releaseSessionDrain()
    if (this.current === entry) this.current = null
  }

  // Synchronous check + release: neither a stale request nor a retry can
  // thaw a newer owner, a pending prepare, or a permanent retire latch.
  private cancelImageFence(ownerToken: string | undefined, now: number): RuntimeRecycleDrainDecision {
    const current = this.current
    if (!current) return { ok: false, status: 503, reason: 'drain_fence_expired' }
    if (current.state !== 'accepted' || !ownerToken?.startsWith('image:') ||
        current.ownerToken !== ownerToken || this.deps.isRetired?.()) {
      return { ok: false, status: 409, reason: 'drain_in_progress' }
    }
    if (!this.deps.isGatewayDrainActive(now) || !this.deps.isSessionDrainActive(now)) {
      return { ok: false, status: 503, reason: 'drain_fence_expired' }
    }
    this.clearAcceptedEntry(current)
    return { ok: true, status: 200, drainTtlMs: 0, cancelled: true }
  }

  private renewAcceptedFence(entry: CoordinatorEntry, now: number): RuntimeRecycleDrainDecision {
    this.deps.armGatewayDrain(now + this.deps.ttlMs)
    const sessionDrain = this.deps.armSessionDrain(this.deps.ttlMs)
    const activeIngress = this.deps.activeIngress()
    const runningDelegateJobs = this.deps.peekRunningDelegateJobs
      ? this.deps.peekRunningDelegateJobs()
      : 0
    if (!sessionDrain.accepted || activeIngress > 0 || runningDelegateJobs > 0) {
      this.clearAcceptedEntry(entry)
      return {
        ok: false,
        status: 409,
        reason: 'active_turn',
        activeIngress,
        activeTurns: sessionDrain.activeTurns,
        ...(this.deps.peekRunningDelegateJobs
          ? { runningDelegateJobs, durableRunning: runningDelegateJobs }
          : {}),
      }
    }

    const finalNow = this.deps.now()
    if (!this.deps.isGatewayDrainActive(finalNow) || !this.deps.isSessionDrainActive(finalNow)) {
      this.clearAcceptedEntry(entry)
      return { ok: false, status: 503, reason: 'drain_fence_expired' }
    }
    if (entry.freezeHolder) {
      this.deps.freezeDelegateDispatch?.(entry.freezeHolder, finalNow + this.deps.ttlMs)
    }
    return {
      ok: true,
      status: 200,
      drainTtlMs: this.deps.ttlMs,
      ...(entry.freezeHolder ? { freezeHolder: entry.freezeHolder } : {}),
      supportsRetire: true,
      renewed: true,
    }
  }

  private latchPermanentRetireFence(
    current: CoordinatorEntry,
    now: number,
  ): RuntimeRecycleDrainDecision {
    const activeIngress = this.deps.activeIngress()
    const runningDelegateJobs = this.deps.peekRunningDelegateJobs
      ? this.deps.peekRunningDelegateJobs()
      : 0
    if (activeIngress > 0 || runningDelegateJobs > 0) {
      this.clearAcceptedEntry(current)
      return {
        ok: false,
        status: 409,
        reason: 'active_turn',
        activeIngress,
        activeTurns: 0,
        ...(this.deps.peekRunningDelegateJobs
          ? { runningDelegateJobs, durableRunning: runningDelegateJobs }
          : {}),
      }
    }

    const sessionRetire = this.deps.retireSessionDrain
      ? this.deps.retireSessionDrain()
      : this.deps.armSessionDrain(Number.MAX_SAFE_INTEGER)
    if (!sessionRetire.accepted) {
      this.clearAcceptedEntry(current)
      return {
        ok: false,
        status: 409,
        reason: 'active_turn',
        activeIngress,
        activeTurns: sessionRetire.activeTurns,
      }
    }

    if (this.deps.retireGatewayDrain) {
      this.deps.retireGatewayDrain()
    } else {
      this.deps.armGatewayDrain(Number.MAX_SAFE_INTEGER)
    }
    if (this.deps.freezeDelegateDispatch) {
      const holder = current.freezeHolder ?? `drain:${now}`
      current.freezeHolder = holder
      this.deps.freezeDelegateDispatch(holder, Number.MAX_SAFE_INTEGER)
    }
    current.state = 'retired'
    return {
      ok: true,
      status: 200,
      drainTtlMs: 0,
      ...(current.freezeHolder ? { freezeHolder: current.freezeHolder } : {}),
      retired: true,
    }
  }

  private retireAcceptedFence(
    ownerToken: string | undefined,
    now: number,
  ): RuntimeRecycleDrainDecision {
    const current = this.current
    if (current === null) {
      return { ok: false, status: 503, reason: 'drain_fence_expired' }
    }
    if (current.state === 'retired') {
      return {
        ok: true,
        status: 200,
        drainTtlMs: 0,
        ...(current.freezeHolder ? { freezeHolder: current.freezeHolder } : {}),
        retired: true,
      }
    }
    if (current.state === 'pending') {
      return { ok: false, status: 409, reason: 'drain_in_progress' }
    }
    const fenceStillActive =
      this.deps.isGatewayDrainActive(now) && this.deps.isSessionDrainActive(now)
    if (
      ownerToken === undefined ||
      current.ownerToken === undefined ||
      current.ownerToken !== ownerToken
    ) {
      if (fenceStillActive) {
        return { ok: false, status: 409, reason: 'drain_in_progress' }
      }
      if (current.freezeHolder) this.deps.thawDelegateDispatch?.(current.freezeHolder)
      this.current = null
      return { ok: false, status: 503, reason: 'drain_fence_expired' }
    }
    if (!fenceStillActive) {
      this.clearAcceptedEntry(current)
      return { ok: false, status: 503, reason: 'drain_fence_expired' }
    }
    return this.latchPermanentRetireFence(current, now)
  }

  attempt(options?: RuntimeRecycleDrainAttemptOptions): Promise<RuntimeRecycleDrainDecision> {
    const ownerToken = normalizeOwnerToken(options?.ownerToken)
    const now = this.deps.now()

    if (options?.mode === 'cancel') {
      try {
        return Promise.resolve(this.cancelImageFence(ownerToken, now))
      } catch (error) {
        return Promise.reject(error)
      }
    }
    if (options?.mode === 'retire') {
      return Promise.resolve(this.retireAcceptedFence(ownerToken, now))
    }

    const current = this.current
    if (current !== null) {
      if (current.state === 'retired') {
        return Promise.resolve({
          ok: false,
          status: 409,
          reason: 'drain_in_progress',
        })
      }
      const fenceStillActive =
        current.state === 'accepted' &&
        this.deps.isGatewayDrainActive(now) &&
        this.deps.isSessionDrainActive(now)
      if (
        fenceStillActive &&
        ownerToken !== undefined &&
        current.ownerToken !== undefined &&
        current.ownerToken === ownerToken
      ) {
        return Promise.resolve(this.renewAcceptedFence(current, now))
      }
      if (current.state === 'pending' || fenceStillActive) {
        return Promise.resolve({
          ok: false,
          status: 409,
          reason: 'drain_in_progress',
        })
      }
      if (current.freezeHolder) this.deps.thawDelegateDispatch?.(current.freezeHolder)
      this.current = null
    }

    const entry: CoordinatorEntry = { state: 'pending', ...(ownerToken ? { ownerToken } : {}) }
    this.current = entry
    return attemptRuntimeRecycleDrain(this.deps).then(
      (decision) => {
        if (decision.ok) {
          entry.state = 'accepted'
          entry.freezeHolder = decision.freezeHolder
          if (ownerToken !== undefined) {
            if (ownerToken.startsWith('image:')) return { ...decision, supportsRetire: true, supportsCancel: true }
            return { ...decision, supportsRetire: true }
          }
        } else if (this.current === entry) {
          this.current = null
        }
        return decision
      },
      (err) => {
        if (this.current === entry) this.current = null
        throw err
      },
    )
  }
}
