/**
 * Shared L1 cutover in-flight tracker and admission fence primitive (OCV5-854).
 *
 * Lives in commercial-logging (L1, scope master+egress) so provider/proxy/hub
 * modules can record in-flight non-survivable work and honor cutover fencing
 * without importing upward into admin-ops (deploy/).
 */
import type { ServerResponse } from 'node:http'

export type NonSurvivableKind =
  | 'externalApi'
  | 'cursorExternal'
  | 'muse'
  | 'flow'
  | 'media'
  | 'studio'
  | 'remoteDriverDrift'

export const DEFAULT_CUTOVER_FENCE_TTL_MS = 900_000
export const MIN_CUTOVER_FENCE_TTL_MS = 1_000
export const MAX_CUTOVER_FENCE_TTL_MS = 3_600_000

export interface CutoverFenceOptions {
  ownerId?: string | null
  ttlMs?: number | null
  force?: boolean
  /** Require an already-active unbroken lease for `ownerId` (fail with FENCE_LEASE_EXPIRED if expired). */
  renewOnly?: boolean
  /** Require the active lease generation to equal `expectedEpoch` (fail with FENCE_EPOCH_MISMATCH on gap). */
  expectedEpoch?: number | null
}

export interface CutoverFenceState {
  fencing: boolean
  ownerId: string | null
  expiresAtMs: number | null
  epoch?: number | null
}

export interface CutoverFenceResult extends CutoverFenceState {
  ok: boolean
  error?:
    | 'FENCE_OWNER_CONFLICT'
    | 'FENCE_OWNER_MISMATCH'
    | 'FENCE_LEASE_EXPIRED'
    | 'FENCE_EPOCH_MISMATCH'
}

export interface CutoverInFlightTrackerOptions {
  now?: () => number
  defaultFenceTtlMs?: number
  onFenceExpired?: (event: { ownerId: string | null; expiredAtMs: number }) => void
}

export interface CutoverInFlightSnapshot {
  activeExternalApi: number
  activeCursorExternal: number
  activeMuse: number
  activeFlow: number
  activeMedia: number
  activeStudio: number
  activeRemoteDriverDrift: number
  nonSurvivableInFlight: number
  fencing: boolean
}

export type CutoverResponseLike = Pick<ServerResponse, 'once'> &
  Partial<Pick<ServerResponse, 'off' | 'destroyed' | 'writableEnded' | 'closed'>>

export interface CutoverInFlightTracker {
  /** Increment in-flight count; returned release() is strictly idempotent. */
  begin(kind: NonSurvivableKind, res?: CutoverResponseLike): () => void
  /** Authoritative provider for open non-durable Muse jobs (replaces HTTP polling count). */
  setMuseJobsGetter(getter: (() => number) | null): void
  /** Toggle cutover admission fence with optional ownerId + bounded TTL auto-expiry. */
  setFencing(enabled: boolean, options?: CutoverFenceOptions): CutoverFenceResult
  getFenceState(): CutoverFenceState
  isFencing(): boolean
  snapshot(): CutoverInFlightSnapshot
  reset(): void
}

function resolveValidFenceTtlMs(raw: number | null | undefined, fallback: number): number {
  if (
    typeof raw === 'number' &&
    Number.isFinite(raw) &&
    raw >= MIN_CUTOVER_FENCE_TTL_MS &&
    raw <= MAX_CUTOVER_FENCE_TTL_MS
  ) {
    return Math.floor(raw)
  }
  return fallback
}

function normalizeFenceOwner(raw: string | null | undefined): string | null {
  return typeof raw === 'string' && raw.trim().length > 0 ? raw.trim() : null
}

interface InternalFenceState {
  fencing: boolean
  ownerId: string | null
  expiresAtMs: number | null
  epoch: number | null
  nextEpochCounter: number
  expiryTimer: ReturnType<typeof setTimeout> | null
}

function clearFenceTimer(state: InternalFenceState): void {
  if (state.expiryTimer !== null) {
    clearTimeout(state.expiryTimer)
    state.expiryTimer = null
  }
}

function expireFenceStateIfNeeded(
  state: InternalFenceState,
  now: () => number,
  onFenceExpired: (ev: { ownerId: string | null; expiredAtMs: number }) => void,
): void {
  if (!state.fencing || state.expiresAtMs === null) return
  if (now() < state.expiresAtMs) return
  const prevOwner = state.ownerId
  const expiredAtMs = state.expiresAtMs
  state.fencing = false
  state.ownerId = null
  state.expiresAtMs = null
  state.epoch = null
  clearFenceTimer(state)
  onFenceExpired({ ownerId: prevOwner, expiredAtMs })
}

function applyFenceEnable(
  state: InternalFenceState,
  reqOwner: string | null,
  ttlMs: number,
  force: boolean,
  renewOnly: boolean,
  expectedEpoch: number | null,
  now: () => number,
  armTimer: (ms: number) => void,
): CutoverFenceResult {
  if (
    state.fencing &&
    state.ownerId !== null &&
    !force &&
    (reqOwner === null || state.ownerId !== reqOwner)
  ) {
    return {
      ok: false,
      error: 'FENCE_OWNER_CONFLICT',
      fencing: true,
      ownerId: state.ownerId,
      expiresAtMs: state.expiresAtMs,
      epoch: state.epoch,
    }
  }
  if (renewOnly && (!state.fencing || state.ownerId !== reqOwner)) {
    return {
      ok: false,
      error: 'FENCE_LEASE_EXPIRED',
      fencing: state.fencing,
      ownerId: state.ownerId,
      expiresAtMs: state.expiresAtMs,
      epoch: state.epoch,
    }
  }
  if (expectedEpoch !== null && (!state.fencing || state.epoch !== expectedEpoch)) {
    return {
      ok: false,
      error: !state.fencing ? 'FENCE_LEASE_EXPIRED' : 'FENCE_EPOCH_MISMATCH',
      fencing: state.fencing,
      ownerId: state.ownerId,
      expiresAtMs: state.expiresAtMs,
      epoch: state.epoch,
    }
  }
  const isFreshGeneration = !state.fencing || state.ownerId !== reqOwner || state.epoch === null
  if (isFreshGeneration) {
    state.nextEpochCounter += 1
    state.epoch = state.nextEpochCounter
  }
  state.fencing = true
  state.ownerId = reqOwner
  state.expiresAtMs = now() + ttlMs
  armTimer(ttlMs)
  return {
    ok: true,
    fencing: true,
    ownerId: state.ownerId,
    expiresAtMs: state.expiresAtMs,
    epoch: state.epoch,
  }
}

function applyFenceDisable(
  state: InternalFenceState,
  reqOwner: string | null,
  force: boolean,
): CutoverFenceResult {
  const ownerConflict =
    state.fencing &&
    state.ownerId !== null &&
    !force &&
    (reqOwner === null || state.ownerId !== reqOwner)
  if (ownerConflict) {
    return {
      ok: false,
      error: 'FENCE_OWNER_MISMATCH',
      fencing: true,
      ownerId: state.ownerId,
      expiresAtMs: state.expiresAtMs,
      epoch: state.epoch,
    }
  }
  state.fencing = false
  state.ownerId = null
  state.expiresAtMs = null
  state.epoch = null
  clearFenceTimer(state)
  return { ok: true, fencing: false, ownerId: null, expiresAtMs: null, epoch: null }
}

function createInFlightRelease(
  counts: Record<NonSurvivableKind, number>,
  kind: NonSurvivableKind,
  res?: CutoverResponseLike,
): () => void {
  // C8 defense-in-depth: never increment or attach finish/close listeners on an already-closed response.
  if (res && (res.destroyed || res.writableEnded || res.closed)) {
    return () => {}
  }
  counts[kind] += 1
  let released = false
  const release = (): void => {
    if (released) return
    released = true
    counts[kind] = Math.max(0, counts[kind] - 1)
    if (res && typeof res.off === 'function') {
      res.off('finish', release)
      res.off('close', release)
    }
  }
  if (res) {
    res.once('finish', release)
    res.once('close', release)
  }
  return release
}

function buildTrackerSnapshot(
  counts: Record<NonSurvivableKind, number>,
  museJobsGetter: (() => number) | null,
  fencing: boolean,
): CutoverInFlightSnapshot {
  const activeExternalApi = counts.externalApi
  const activeCursorExternal = counts.cursorExternal
  const activeMuse = counts.muse + (museJobsGetter ? Math.max(0, museJobsGetter()) : 0)
  const activeFlow = counts.flow
  const activeMedia = counts.media
  const activeStudio = counts.studio
  const activeRemoteDriverDrift = counts.remoteDriverDrift
  return {
    activeExternalApi,
    activeCursorExternal,
    activeMuse,
    activeFlow,
    activeMedia,
    activeStudio,
    activeRemoteDriverDrift,
    nonSurvivableInFlight:
      activeExternalApi +
      activeCursorExternal +
      activeMuse +
      activeFlow +
      activeMedia +
      activeStudio +
      activeRemoteDriverDrift,
    fencing,
  }
}

function defaultOnFenceExpired(ev: { ownerId: string | null; expiredAtMs: number }): void {
  console.warn(
    `[cutover-fence] auto-expired admission fence ownerId=${ev.ownerId ?? '<none>'} expiredAtMs=${ev.expiredAtMs}`,
  )
}

export function createCutoverInFlightTracker(
  trackerOptions: CutoverInFlightTrackerOptions = {},
): CutoverInFlightTracker {
  const now = trackerOptions.now ?? (() => Date.now())
  const defaultTtlMs = resolveValidFenceTtlMs(
    trackerOptions.defaultFenceTtlMs,
    DEFAULT_CUTOVER_FENCE_TTL_MS,
  )
  const onFenceExpired = trackerOptions.onFenceExpired ?? defaultOnFenceExpired
  const counts: Record<NonSurvivableKind, number> = {
    externalApi: 0,
    cursorExternal: 0,
    muse: 0,
    flow: 0,
    media: 0,
    studio: 0,
    remoteDriverDrift: 0,
  }
  let museJobsGetter: (() => number) | null = null
  const fence: InternalFenceState = {
    fencing: false,
    ownerId: null,
    expiresAtMs: null,
    epoch: null,
    nextEpochCounter: 0,
    expiryTimer: null,
  }
  const expire = (): void => expireFenceStateIfNeeded(fence, now, onFenceExpired)
  const armExpiryTimer = (ttlMs: number): void => {
    clearFenceTimer(fence)
    const timer = setTimeout(expire, ttlMs)
    timer.unref?.()
    fence.expiryTimer = timer
  }

  return {
    begin: (kind, res) => createInFlightRelease(counts, kind, res),
    setMuseJobsGetter: (getter) => {
      museJobsGetter = getter
    },
    setFencing(enabled, options) {
      expire()
      const reqOwner = normalizeFenceOwner(options?.ownerId)
      const force = options?.force === true
      if (enabled) {
        const ttlMs = resolveValidFenceTtlMs(options?.ttlMs, defaultTtlMs)
        const renewOnly = options?.renewOnly === true
        const expectedEpoch =
          typeof options?.expectedEpoch === 'number' && Number.isInteger(options.expectedEpoch)
            ? options.expectedEpoch
            : null
        return applyFenceEnable(
          fence,
          reqOwner,
          ttlMs,
          force,
          renewOnly,
          expectedEpoch,
          now,
          armExpiryTimer,
        )
      }
      return applyFenceDisable(fence, reqOwner, force)
    },
    getFenceState() {
      expire()
      return {
        fencing: fence.fencing,
        ownerId: fence.ownerId,
        expiresAtMs: fence.expiresAtMs,
        epoch: fence.epoch,
      }
    },
    isFencing() {
      expire()
      return fence.fencing
    },
    snapshot() {
      expire()
      return buildTrackerSnapshot(counts, museJobsGetter, fence.fencing)
    },
    reset() {
      counts.externalApi = 0
      counts.cursorExternal = 0
      counts.muse = 0
      counts.flow = 0
      counts.media = 0
      counts.studio = 0
      counts.remoteDriverDrift = 0
      museJobsGetter = null
      fence.fencing = false
      fence.ownerId = null
      fence.expiresAtMs = null
      clearFenceTimer(fence)
    },
  }
}

/** Process-wide default tracker shared across Master in-process non-survivable listeners. */
export const defaultCutoverInFlightTracker = createCutoverInFlightTracker()

export const CUTOVER_FENCING_ERROR_CODE = 'CUTOVER_FENCING_RETRY_LATER'

/**
 * Reject a new non-survivable HTTP request when cutover fencing is active.
 * Returns true if the request was rejected with 503 + Retry-After: 1.
 */
export function rejectIfCutoverFencing(
  res: ServerResponse,
  tracker: Pick<CutoverInFlightTracker, 'isFencing'> = defaultCutoverInFlightTracker,
): boolean {
  if (!tracker.isFencing()) return false
  if (!res.headersSent && !res.destroyed) {
    res.statusCode = 503
    res.setHeader('Retry-After', '1')
    res.setHeader('Content-Type', 'application/json; charset=utf-8')
    res.end(JSON.stringify({ ok: false, error: CUTOVER_FENCING_ERROR_CODE }))
  }
  return true
}
