// Per-owner prepare / retire / cancel state. The one-shot attempt only
// acquires and checks a fence; persistent ownership belongs to this coordinator.
import {
  type RuntimeRecycleDrainDecision,
  type RuntimeRecycleDrainDeps,
  attemptRuntimeRecycleDrain,
} from './recycleAttempt.js'

export type RuntimeRecycleDrainMode = 'prepare' | 'retire' | 'cancel'

export interface RuntimeRecycleDrainAttemptOptions {
  ownerToken?: string
  mode?: RuntimeRecycleDrainMode
}

function normalizeOwnerToken(raw: string | undefined): string | undefined {
  if (typeof raw !== 'string') return undefined
  const trimmed = raw.trim()
  return trimmed.length > 0 && trimmed.length <= 128 ? trimmed : undefined
}

interface CoordinatorEntry {
  state: 'pending' | 'accepted' | 'retired'
  freezeHolder?: string
  ownerToken?: string
}

export class RuntimeRecycleDrainCoordinator {
  private current: CoordinatorEntry | null = null

  constructor(private readonly deps: RuntimeRecycleDrainDeps) {}

  /** An idempotent retire ACK to another caller must not change this proof. */
  retiredWithLocalVolumes(): boolean {
    return this.current?.state === 'retired' &&
      this.current.ownerToken?.startsWith('image:local-volumes:') === true
  }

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
