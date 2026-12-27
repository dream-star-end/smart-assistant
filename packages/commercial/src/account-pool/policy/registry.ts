/**
 * OCV5-424 — service pool registry + the single recovery actor.
 *
 * Each storage (claude_accounts, api_relay_credentials, pool_api_keys,
 * box_claude_profiles, and later Gemini OAuth accounts) registers one adapter.
 * The shared actor drives recovery for all of them on one timer:
 *   1. half-open members whose plain cooldown (rate_limited/quota/upstream) expired;
 *   2. probe members whose auth/credential cooldown is due, then apply the result
 *      through the shared decideProbe (success → active, failure → longer backoff,
 *      transient → retry soon without escalating).
 * Pools never run their own recovery timers.
 */

import { listPoolAdapters, type PoolAdapter, type DueProbe, type ProbeResult } from '../../providers/poolInventory.js'
export { listPoolAdapters, type PoolAdapter, type DueProbe, type ProbeResult }
export {
  type PoolMemberView,
  registerPoolAdapter,
  unregisterPoolAdapter,
  _resetPoolRegistryForTest,
} from '../../providers/poolInventory.js'

export interface PoolRecoveryActorDeps {
  intervalMs?: number
  /** Max probes per adapter per tick (probes call providers; keep it gentle). */
  probesPerTick?: number
  runOnStart?: boolean
  adapters?: () => PoolAdapter[]
  onError?: (msg: string, err: unknown) => void
}

export interface PoolRecoveryTickResult {
  halfOpened: number
  probed: number
  recovered: number
}

export interface PoolRecoveryActorHandle {
  stop(): void
  runNow(): Promise<PoolRecoveryTickResult>
}

export const DEFAULT_POOL_RECOVERY_INTERVAL_MS = 60_000
export const DEFAULT_PROBES_PER_TICK = 3

export function startPoolRecoveryActor(deps: PoolRecoveryActorDeps = {}): PoolRecoveryActorHandle {
  const intervalMs = Math.max(1000, deps.intervalMs ?? DEFAULT_POOL_RECOVERY_INTERVAL_MS)
  const perTick = Math.max(1, deps.probesPerTick ?? DEFAULT_PROBES_PER_TICK)
  const getAdapters = deps.adapters ?? listPoolAdapters
  const onError =
    deps.onError ??
    ((msg: string, err: unknown): void => {
      // eslint-disable-next-line no-console
      console.warn(`[poolRecovery] ${msg}:`, err)
    })
  let stopped = false
  let running: Promise<PoolRecoveryTickResult> | null = null

  async function tickOnce(): Promise<PoolRecoveryTickResult> {
    const out: PoolRecoveryTickResult = { halfOpened: 0, probed: 0, recovered: 0 }
    for (const a of getAdapters()) {
      if (stopped) break
      try {
        out.halfOpened += await a.halfOpenDue()
      } catch (err) {
        onError(`${a.name} halfOpen failed`, err)
      }
      let due: DueProbe[] = []
      try {
        due = await a.listDueProbes(perTick)
      } catch (err) {
        onError(`${a.name} listDueProbes failed`, err)
      }
      for (const m of due) {
        if (stopped) break
        let result: ProbeResult
        try {
          result = await a.probe(m)
        } catch (err) {
          result = { ok: false, transient: true, detail: `probe_threw:${(err as Error)?.name ?? 'error'}` }
        }
        out.probed += 1
        if (result.ok) out.recovered += 1
        try {
          await a.applyProbeResult(m, result)
        } catch (err) {
          onError(`${a.name} applyProbeResult failed`, err)
        }
      }
    }
    return out
  }

  // Single-flight: a slow probe never overlaps the next tick.
  function runOneTick(): Promise<PoolRecoveryTickResult> {
    if (running) return running
    running = tickOnce().finally(() => {
      running = null
    })
    return running
  }

  const timer = setInterval(() => {
    if (stopped) return
    void runOneTick().catch((err) => onError('tick crashed', err))
  }, intervalMs)
  if (typeof timer.unref === 'function') timer.unref()
  if (deps.runOnStart) void runOneTick().catch((err) => onError('initial tick crashed', err))

  return {
    stop() {
      stopped = true
      clearInterval(timer)
    },
    runNow: runOneTick,
  }
}
