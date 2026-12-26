import { preheatOverrides } from './gatewayRuntimeSettings.js'
import type { CodexProviderConfigOverride } from './engine/codexShared.js'
import type { AgentSession } from './sessionTypes.js'
import {
  SPECULATIVE_PREHEAT_LIMIT_IDS,
  speculativePreheatLimits,
} from './speculativePreheatLimits.js'

export type PreheatPreparation = {
  effortLevel?: string
  model?: string
  codexRoute?: CodexProviderConfigOverride
  reason?: string
}

type Host = {
  sessions: Map<string, AgentSession>
  _promptQueueHolds: (session: AgentSession) => boolean
  _maxResidentRunners?: number
}
type Reservation = { session: AgentSession; runner: AgentSession['runner']; timer?: ReturnType<typeof setTimeout> }
const owners = new WeakMap<object, Map<string, Reservation>>()
const debounceStamps = new WeakMap<object, Map<string, number>>()

export const DEFAULT_MAX_UNUSED_PREHEATS = speculativePreheatLimits.resolve(
  SPECULATIVE_PREHEAT_LIMIT_IDS.defaultMaxUnused,
)
export const UNUSED_PREHEAT_TTL_MS = speculativePreheatLimits.resolve(
  SPECULATIVE_PREHEAT_LIMIT_IDS.unusedTtlMs,
)
export const DEFAULT_PREHEAT_DEBOUNCE_MS = speculativePreheatLimits.resolve(
  SPECULATIVE_PREHEAT_LIMIT_IDS.defaultDebounceMs,
)

function parseBoundedInt(raw: string | undefined, fallback: number, min: number, max: number): number {
  if (!raw) return fallback
  const n = Number(raw.trim())
  if (!Number.isFinite(n)) return fallback
  return Math.max(min, Math.min(max, Math.floor(n)))
}

export function resolveMaxUnusedPreheats(env?: NodeJS.ProcessEnv): number {
  return parseBoundedInt(
    preheatOverrides(env).concurrent,
    speculativePreheatLimits.resolve(SPECULATIVE_PREHEAT_LIMIT_IDS.defaultMaxUnused),
    speculativePreheatLimits.resolve(SPECULATIVE_PREHEAT_LIMIT_IDS.minUnusedCap),
    speculativePreheatLimits.resolve(SPECULATIVE_PREHEAT_LIMIT_IDS.maxUnusedCap),
  )
}

export function resolveUnusedPreheatTtlMs(env?: NodeJS.ProcessEnv): number {
  return parseBoundedInt(
    preheatOverrides(env).ttl,
    speculativePreheatLimits.resolve(SPECULATIVE_PREHEAT_LIMIT_IDS.unusedTtlMs),
    speculativePreheatLimits.resolve(SPECULATIVE_PREHEAT_LIMIT_IDS.minUnusedTtlMs),
    speculativePreheatLimits.resolve(SPECULATIVE_PREHEAT_LIMIT_IDS.maxUnusedTtlMs),
  )
}

export function resolvePreheatDebounceMs(env?: NodeJS.ProcessEnv): number {
  return parseBoundedInt(
    preheatOverrides(env).debounce,
    speculativePreheatLimits.resolve(SPECULATIVE_PREHEAT_LIMIT_IDS.defaultDebounceMs),
    speculativePreheatLimits.resolve(SPECULATIVE_PREHEAT_LIMIT_IDS.minDebounceMs),
    speculativePreheatLimits.resolve(SPECULATIVE_PREHEAT_LIMIT_IDS.maxDebounceMs),
  )
}

export function isRemotePreheatRunner(runner: unknown): boolean {
  if (!runner || typeof runner !== 'object') return false
  return (runner as { executionBackend?: unknown }).executionBackend !== undefined
}

/** True when a runner currently holds a live container-local process (active turn or idle warm process). */
export function hasLiveLocalProcess(runner: unknown): boolean {
  if (!runner || typeof runner !== 'object') return false
  const r = runner as { isRunning?: boolean; hasWarmProcess?: boolean }
  if (r.isRunning === true) return true
  return r.hasWarmProcess === true && !isRemotePreheatRunner(runner)
}

export interface ReserveUnusedPreheatOptions {
  readonly maxSlots?: number
  readonly maxResidentRunners?: number
  readonly memoryPressure?: boolean
}

export function shouldSkipPreheatDebounce(
  host: object,
  sessionKey: string,
  modelKey = '',
  nowMs = Date.now(),
  debounceMs = resolvePreheatDebounceMs(),
): boolean {
  const stamps = debounceStamps.get(host)
  if (!stamps) return false
  const key = `${sessionKey}:${modelKey}`
  const last = stamps.get(key)
  return last !== undefined && nowMs - last < debounceMs
}

export function recordPreheatAttempt(
  host: object,
  sessionKey: string,
  modelKey = '',
  nowMs = Date.now(),
  debounceMs = resolvePreheatDebounceMs(),
): void {
  let stamps = debounceStamps.get(host)
  if (!stamps) {
    stamps = new Map()
    debounceStamps.set(host, stamps)
  }
  stamps.set(`${sessionKey}:${modelKey}`, nowMs)
  if (speculativePreheatLimits.enforce(SPECULATIVE_PREHEAT_LIMIT_IDS.maxDebounceEntries, stamps.size).exceeded) {
    for (const [k, ts] of stamps) {
      if (nowMs - ts >= debounceMs) stamps.delete(k)
    }
  }
}

export function clearPreheatDebounce(host: object): void {
  debounceStamps.get(host)?.clear()
}

/** Bounded unused speculative runners per user container (default 2, env-configurable) with OOM guardrails. */
export function reserveUnusedPreheat(
  host: Host,
  session: AgentSession,
  opts: ReserveUnusedPreheatOptions = {},
): 'reserved' | 'already_running' | 'skipped_cap' {
  let entries = owners.get(host)
  if (!entries) { entries = new Map(); owners.set(host, entries) }
  if (entries.has(session.sessionKey)) return 'already_running'
  if (opts.memoryPressure === true) return 'skipped_cap'
  const maxSlots = Math.max(1, opts.maxSlots ?? resolveMaxUnusedPreheats())
  if (entries.size >= maxSlots) return 'skipped_cap'
  const maxResident = opts.maxResidentRunners ?? host._maxResidentRunners
  if (typeof maxResident === 'number' && Number.isFinite(maxResident) && maxResident > 0) {
    let runningCount = 0
    for (const s of host.sessions.values()) {
      if (!entries.has(s.sessionKey) && hasLiveLocalProcess(s.runner)) runningCount += 1
    }
    if (runningCount + entries.size >= maxResident) return 'skipped_cap'
  }
  entries.set(session.sessionKey, { session, runner: session.runner })
  return 'reserved'
}
/** Called only after runner.submitTurn; rejected/cancelled admissions retain their TTL. */
export function consumeUnusedPreheat(host: object, session: AgentSession): void {
  const entries = owners.get(host)
  const entry = entries?.get(session.sessionKey)
  if (!entry || entry.session !== session) return
  if (entry.timer) clearTimeout(entry.timer)
  entries!.delete(session.sessionKey)
}
export function clearUnusedPreheats(host: object): void {
  const entries = owners.get(host)
  if (entries) {
    for (const entry of entries.values()) if (entry.timer) clearTimeout(entry.timer)
    entries.clear()
  }
  clearPreheatDebounce(host)
}
export function armUnusedPreheat(host: Host, session: AgentSession, ttlMs = resolveUnusedPreheatTtlMs()): void {
  const entries = owners.get(host)
  const entry = entries?.get(session.sessionKey)
  if (!entry || entry.session !== session || entry.timer) return
  entry.timer = setTimeout(() => {
    entry.timer = undefined
    void (async () => {
      const prev = session.lock
      let release = () => {}
      session.lock = new Promise<void>(r => { release = r })
      try {
        await prev
        if (entries!.get(session.sessionKey) !== entry) return
        if (host.sessions.get(session.sessionKey) !== session || session.runner !== entry.runner ||
          session._plannedTeardown || session._replacing) {
          consumeUnusedPreheat(host, session)
          return
        }
        if ((session._activeTurnCount ?? 0) > 0 || (session._idleInternalTurns ?? 0) > 0 ||
          host._promptQueueHolds(session)) {
          // A pending admission has not used the engine yet. Keep both capacity and
          // a retry timer, so a Stop/permission rejection cannot leak an unused CLI.
          armUnusedPreheat(host, session, 1_000)
          return
        }
        // Remote lanes warm ToolHost/catalog caches without spawning a killable local CLI;
        // calling shutdown() would permanently terminate the remote lane.
        if (!isRemotePreheatRunner(entry.runner)) {
          await entry.runner.shutdown()
        }
        consumeUnusedPreheat(host, session)
      } finally { release() }
    })().catch(() => { /* keep the reservation on shutdown failure; never grow speculative residence */ })
  }, ttlMs)
  entry.timer.unref?.()
}
