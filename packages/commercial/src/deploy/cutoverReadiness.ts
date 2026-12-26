/**
 * Master dual-slot cutover readiness tracker, admission fence & private control-port handlers (OCV5-854).
 *
 * Exposes five authenticated private-port endpoints (x-oc-egress-secret):
 *   - POST /internal/v5/deploy/refresh-desired
 *   - GET  /internal/v5/cutover-readiness
 *   - POST /internal/v5/cutover-fence
 *   - POST /internal/v5/drain-ws
 *   - POST /internal/v5/refresh-platform-bundle
 */
import type { IncomingMessage, ServerResponse } from 'node:http'
import { isRecord, readBoundedJson, sendJson } from '@openclaude/kernel'
import { SupervisorError } from '../types/containerErrors.js'
import {
  CUTOVER_FENCING_ERROR_CODE,
  type CutoverFenceOptions,
  type CutoverFenceResult,
  type CutoverFenceState,
  type CutoverInFlightSnapshot,
  type CutoverInFlightTracker,
  type CutoverInFlightTrackerOptions,
  DEFAULT_CUTOVER_FENCE_TTL_MS,
  MAX_CUTOVER_FENCE_TTL_MS,
  MIN_CUTOVER_FENCE_TTL_MS,
  type NonSurvivableKind,
  createCutoverInFlightTracker,
  defaultCutoverInFlightTracker,
  rejectIfCutoverFencing,
} from '../logging/cutoverInFlight.js'
import type { ControlListener } from './controlListener.js'
import type { DesiredWatch, Slot } from './deployState.js'
import type { LeadershipStatus } from './leaderLease.js'

export {
  CUTOVER_FENCING_ERROR_CODE,
  createCutoverInFlightTracker,
  DEFAULT_CUTOVER_FENCE_TTL_MS,
  defaultCutoverInFlightTracker,
  MAX_CUTOVER_FENCE_TTL_MS,
  MIN_CUTOVER_FENCE_TTL_MS,
  rejectIfCutoverFencing,
  type CutoverFenceOptions,
  type CutoverFenceResult,
  type CutoverFenceState,
  type CutoverInFlightSnapshot,
  type CutoverInFlightTracker,
  type CutoverInFlightTrackerOptions,
  type NonSurvivableKind,
}

const FENCE_OWNER_RE = /^[A-Za-z0-9._:@/-]{1,128}$/
const BUNDLE_PATH_CONTROL_CHAR_RE = /[\u0000-\u001f\u007f]/

export const DEPLOY_REFRESH_DESIRED_PATH = '/internal/v5/deploy/refresh-desired'
export const CUTOVER_READINESS_PATH = '/internal/v5/cutover-readiness'
export const CUTOVER_FENCE_PATH = '/internal/v5/cutover-fence'
export const DRAIN_WS_PATH = '/internal/v5/drain-ws'
export const REFRESH_PLATFORM_BUNDLE_PATH = '/internal/v5/refresh-platform-bundle'

const MAX_FENCE_BODY_BYTES = 4_096

export interface RemoteRelayReadinessSnapshot {
  readonly external: boolean
  readonly healthy: boolean
  readonly disabled?: boolean
  readonly slot: 'A' | 'B' | null
  readonly instanceId: string | null
  readonly activeCount: number
}

interface RuntimeMountProof {
  runtimeRelease?: string
  runtimeImageId?: string
}

export interface PlatformBundleSnapshot extends RuntimeMountProof {
  bundlePath: string | null
  bundleResolvedPath: string | null
  bundleRev: string | null
  bootHash: string | null
}

export interface PlatformBundleRefreshResult extends RuntimeMountProof {
  bundlePath: string
  bundleResolvedPath: string
  bundleRev: string
  bootHash: string
  previousBundleRev: string | null
}

export interface CutoverControlDeps {
  slot: Slot
  secret: string | undefined
  verifySecret: (presented: string, expected: string) => boolean
  getLeadership: () => LeadershipStatus
  getControlListener: () => Pick<ControlListener, 'status' | 'isVipOwner'> | undefined
  desiredWatch?: Pick<DesiredWatch, 'current' | 'refreshNow' | 'pollNow'>
  tracker?: CutoverInFlightTracker
  getActiveBrowserWs?: () => number
  drainBrowserWebSockets?: () => number
  /** Real runtime ContainerLink capability (links !== null on userChatBridge). */
  getContainerLinkEnabled?: () => boolean
  /** Optional extra hook invoked after desiredWatch refreshes. */
  onDesiredRefreshed?: () => Promise<void> | void
  /** Optional live readiness probe for the standalone external remote-relay daemon. */
  probeRemoteRelayReadiness?: () => Promise<RemoteRelayReadinessSnapshot>
  /** Optional observational active turn dispatches count (never blocks cutover drain). */
  getActiveTurnDispatches?: () => number
  /** Current in-memory platform bundle tuple snapshot for cutover readiness reporting. */
  getPlatformBundleSnapshot?: () => PlatformBundleSnapshot
  /** Hot-refresh in-memory platform bundle tuple after MANIFEST + current symlink verification. */
  refreshPlatformBundle?: (bundlePath: string) => PlatformBundleRefreshResult
}

function authorizePrivateControl(
  req: IncomingMessage,
  res: ServerResponse,
  deps: Pick<CutoverControlDeps, 'secret' | 'verifySecret'>,
): boolean {
  if (!deps.secret) {
    sendJson(res, 503, { ok: false, error: 'EGRESS_SECRET_UNSET' })
    return false
  }
  const presented = req.headers['x-oc-egress-secret']
  if (typeof presented !== 'string' || !deps.verifySecret(presented, deps.secret)) {
    sendJson(res, 401, { ok: false, error: 'UNAUTHORIZED' })
    return false
  }
  return true
}

function isVipOwned(deps: CutoverControlDeps): boolean {
  const listener = deps.getControlListener()
  if (!listener) return false
  return typeof listener.isVipOwner === 'function'
    ? listener.isVipOwner()
    : listener.status().vipBound === true
}

async function readSmallJsonObject(req: IncomingMessage): Promise<Record<string, unknown> | null> {
  try {
    const parsed = await readBoundedJson(req, MAX_FENCE_BODY_BYTES)
    return isRecord(parsed) ? parsed : null
  } catch {
    return null
  }
}

/**
 * Dispatch the four cutover private-control endpoints.
 * Returns true if the request path was matched and handled (or is being handled asynchronously).
 */
function handleCutoverFencePost(
  req: IncomingMessage,
  res: ServerResponse,
  deps: CutoverControlDeps,
  tracker: CutoverInFlightTracker,
): boolean {
  if (req.method !== 'POST') {
    sendJson(res, 405, { ok: false, error: 'METHOD_NOT_ALLOWED' })
    return true
  }
  if (!authorizePrivateControl(req, res, deps)) return true
  void readSmallJsonObject(req)
    .then((body) => {
      if (!body || typeof body.enabled !== 'boolean') {
        sendJson(res, 400, { ok: false, error: 'INVALID_FENCE_BODY' })
        return
      }
      let ownerId: string | undefined
      if (body.ownerId !== undefined && body.ownerId !== null) {
        if (typeof body.ownerId !== 'string' || !FENCE_OWNER_RE.test(body.ownerId)) {
          sendJson(res, 400, { ok: false, error: 'INVALID_FENCE_OWNER' })
          return
        }
        ownerId = body.ownerId
      }
      let ttlMs: number | undefined
      if (body.ttlMs !== undefined && body.ttlMs !== null) {
        if (
          typeof body.ttlMs !== 'number' ||
          !Number.isInteger(body.ttlMs) ||
          body.ttlMs < MIN_CUTOVER_FENCE_TTL_MS ||
          body.ttlMs > MAX_CUTOVER_FENCE_TTL_MS
        ) {
          sendJson(res, 400, { ok: false, error: 'INVALID_FENCE_TTL' })
          return
        }
        ttlMs = body.ttlMs
      }
      let expectedEpoch: number | undefined
      if (body.expectedEpoch !== undefined && body.expectedEpoch !== null) {
        if (
          typeof body.expectedEpoch !== 'number' ||
          !Number.isInteger(body.expectedEpoch) ||
          body.expectedEpoch < 1
        ) {
          sendJson(res, 400, { ok: false, error: 'INVALID_FENCE_EPOCH' })
          return
        }
        expectedEpoch = body.expectedEpoch
      }
      if (body.renewOnly !== undefined && typeof body.renewOnly !== 'boolean') {
        sendJson(res, 400, { ok: false, error: 'INVALID_FENCE_RENEW_ONLY' })
        return
      }
      const result = tracker.setFencing(body.enabled, {
        ownerId: ownerId ?? null,
        ttlMs: ttlMs ?? null,
        force: body.force === true,
        renewOnly: body.renewOnly === true,
        expectedEpoch: expectedEpoch ?? null,
      })
      if (!result.ok) {
        sendJson(res, 409, {
          ok: false,
          error: result.error ?? 'FENCE_OWNER_CONFLICT',
          slot: deps.slot,
          fencing: result.fencing,
          ownerId: result.ownerId,
          expiresAtMs: result.expiresAtMs,
          epoch: result.epoch ?? null,
          fenceEpoch: result.epoch ?? null,
        })
        return
      }
      const responseBody: Record<string, unknown> = {
        ok: true,
        slot: deps.slot,
        fencing: result.fencing,
      }
      if (ownerId !== undefined || ttlMs !== undefined || result.ownerId !== null) {
        responseBody.ownerId = result.ownerId
        responseBody.fenceOwnerId = result.ownerId
        responseBody.expiresAtMs = result.expiresAtMs
        responseBody.fenceExpiresAtMs = result.expiresAtMs
        responseBody.epoch = result.epoch ?? null
        responseBody.fenceEpoch = result.epoch ?? null
      }
      sendJson(res, 200, responseBody)
    })
    .catch(() => {
      sendJson(res, 400, { ok: false, error: 'INVALID_FENCE_BODY' })
    })
  return true
}

function isValidBundlePathInput(value: unknown): value is string {
  return (
    typeof value === 'string' &&
    value.length > 1 &&
    value.startsWith('/') &&
    value.trim() === value &&
    !BUNDLE_PATH_CONTROL_CHAR_RE.test(value)
  )
}

function handleRefreshPlatformBundlePost(
  req: IncomingMessage,
  res: ServerResponse,
  deps: CutoverControlDeps,
): boolean {
  if (req.method !== 'POST') {
    sendJson(res, 405, { ok: false, error: 'METHOD_NOT_ALLOWED' })
    return true
  }
  if (!authorizePrivateControl(req, res, deps)) return true
  const refresh = deps.refreshPlatformBundle
  if (!refresh) {
    sendJson(res, 501, { ok: false, error: 'PLATFORM_BUNDLE_REFRESH_UNSUPPORTED' })
    return true
  }
  void readSmallJsonObject(req)
    .then((body) => {
      const bundlePath = body?.bundlePath
      if (!isValidBundlePathInput(bundlePath)) {
        sendJson(res, 400, { ok: false, error: 'INVALID_BUNDLE_PATH' })
        return
      }
      try {
        const refreshed = refresh(bundlePath)
        sendJson(res, 200, {
          ok: true,
          slot: deps.slot,
          bundlePath: refreshed.bundlePath,
          bundleResolvedPath: refreshed.bundleResolvedPath,
          bundleRev: refreshed.bundleRev,
          bootHash: refreshed.bootHash,
          previousBundleRev: refreshed.previousBundleRev,
          runtimeRelease: refreshed.runtimeRelease,
          runtimeImageId: refreshed.runtimeImageId,
        })
      } catch (err) {
        const isActivationInProgress =
          err instanceof SupervisorError && err.code === 'RuntimeActivationInProgress'
        const rawCode = (err as { code?: unknown } | null)?.code
        const code =
          typeof rawCode === 'string' && rawCode.length > 0
            ? rawCode
            : 'PLATFORM_BUNDLE_REFRESH_FAILED'
        const message = err instanceof Error ? err.message : String(err)
        sendJson(res, isActivationInProgress ? 409 : 400, {
          ok: false,
          error: code,
          message,
        })
      }
    })
    .catch(() => {
      sendJson(res, 400, { ok: false, error: 'INVALID_BUNDLE_PATH' })
    })
  return true
}

export function handleCutoverControlRequest(
  req: IncomingMessage,
  res: ServerResponse,
  deps: CutoverControlDeps,
): boolean {
  const [urlPath, rawQuery = ''] = (req.url ?? '').split('?', 2)
  const queryParams = new URLSearchParams(rawQuery)
  if (
    urlPath !== DEPLOY_REFRESH_DESIRED_PATH &&
    urlPath !== CUTOVER_READINESS_PATH &&
    urlPath !== CUTOVER_FENCE_PATH &&
    urlPath !== DRAIN_WS_PATH &&
    urlPath !== REFRESH_PLATFORM_BUNDLE_PATH
  ) {
    return false
  }

  const tracker = deps.tracker ?? defaultCutoverInFlightTracker

  if (urlPath === CUTOVER_READINESS_PATH) {
    if (req.method !== 'GET') {
      sendJson(res, 405, { ok: false, error: 'METHOD_NOT_ALLOWED' })
      return true
    }
    if (!authorizePrivateControl(req, res, deps)) return true

    const includeCapabilities = queryParams.get('capabilities') === '1'
    res.setHeader('x-oc-cutover-fence-owner', '1')
    const defaultRelay: RemoteRelayReadinessSnapshot = {
      external: false,
      healthy: false,
      disabled: false,
      slot: null,
      instanceId: null,
      activeCount: 0,
    }
    const buildReadinessBody = (relay: RemoteRelayReadinessSnapshot): Record<string, unknown> => {
      const snap = tracker.snapshot()
      const fenceState = tracker.getFenceState()
      const activeBrowserWs = Math.max(0, deps.getActiveBrowserWs?.() ?? 0)
      const leadership = deps.getLeadership()
      const body: Record<string, unknown> = {
        ok: true,
        slot: deps.slot,
        role: leadership.state,
        vipOwner: isVipOwned(deps),
        fencing: snap.fencing,
        draining: snap.fencing,
        containerLinkEnabled: Boolean(deps.getContainerLinkEnabled?.()),
        activeExternalApi: snap.activeExternalApi,
        activeCursorExternal: snap.activeCursorExternal,
        activeMuse: snap.activeMuse,
        activeFlow: snap.activeFlow,
        activeMedia: snap.activeMedia,
        activeStudio: snap.activeStudio,
        activeRemoteDriverDrift: snap.activeRemoteDriverDrift,
        activeBrowserWs,
        nonSurvivableInFlight: snap.nonSurvivableInFlight,
        inFlightByKind: {
          externalApi: snap.activeExternalApi,
          cursorExternal: snap.activeCursorExternal,
          muse: snap.activeMuse,
          flow: snap.activeFlow,
          media: snap.activeMedia,
          studio: snap.activeStudio,
          remoteDriverDrift: snap.activeRemoteDriverDrift,
        },
        inFlightTrackerV2: true,
        remoteRelayExternal: relay.external,
        remoteRelayHealthy: relay.healthy,
        remoteRelayDisabled: Boolean(relay.disabled),
        remoteRelaySlot: relay.slot,
        remoteRelayInstanceId: relay.instanceId,
        remoteRelayActiveCount: Math.max(0, relay.activeCount),
      }
      if (typeof deps.getActiveTurnDispatches === 'function') {
        body.activeTurnDispatches = Math.max(0, deps.getActiveTurnDispatches())
      }
      if (typeof deps.getPlatformBundleSnapshot === 'function') {
        const bundleSnap = deps.getPlatformBundleSnapshot()
        body.platformBundleRev = bundleSnap.bundleRev ?? null
        body.platformBundleBootHash = bundleSnap.bootHash ?? null
        if (includeCapabilities && bundleSnap.runtimeRelease && bundleSnap.runtimeImageId) {
          body.runtimeRelease = bundleSnap.runtimeRelease
          body.runtimeImageId = bundleSnap.runtimeImageId
        }
      }
      if (includeCapabilities) {
        const platformBundleRefreshSupported = Boolean(deps.refreshPlatformBundle)
        body.fenceOwnerSupported = true
        body.fenceTtlSupported = true
        body.fenceEpochSupported = true
        body.inFlightTrackerV2 = true
        body.platformBundleRefreshSupported = platformBundleRefreshSupported
        body.capabilities = {
          fenceOwnerSupported: true,
          fenceTtlSupported: true,
          fenceEpochSupported: true,
          inFlightTrackerV2: true,
          platformBundleRefreshSupported,
        }
      }
      if (fenceState.fencing) {
        body.fenceOwnerId = fenceState.ownerId
        body.fenceExpiresAtMs = fenceState.expiresAtMs
        body.fenceEpoch = fenceState.epoch ?? null
      }
      return body
    }

    const probe = deps.probeRemoteRelayReadiness
    if (!probe) {
      sendJson(res, 200, buildReadinessBody(defaultRelay))
      return true
    }

    void (async () => {
      let relay: RemoteRelayReadinessSnapshot = defaultRelay
      try {
        const probed = await probe()
        const external = Boolean(probed.external)
        const disabled = external && Boolean(probed.disabled)
        const slot = probed.slot === 'A' || probed.slot === 'B' ? probed.slot : null
        const instanceId =
          typeof probed.instanceId === 'string' && probed.instanceId.length > 0
            ? probed.instanceId
            : null
        const activeCount =
          typeof probed.activeCount === 'number' && Number.isFinite(probed.activeCount)
            ? Math.max(0, probed.activeCount)
            : 0
        relay = {
          external,
          healthy: external && !disabled && Boolean(probed.healthy) && instanceId !== null,
          disabled,
          slot,
          instanceId,
          activeCount: disabled ? 0 : activeCount,
        }
      } catch {
        relay = defaultRelay
      }
      sendJson(res, 200, buildReadinessBody(relay))
    })()
    return true
  }

  if (urlPath === CUTOVER_FENCE_PATH) {
    return handleCutoverFencePost(req, res, deps, tracker)
  }

  if (urlPath === REFRESH_PLATFORM_BUNDLE_PATH) {
    return handleRefreshPlatformBundlePost(req, res, deps)
  }

  if (urlPath === DRAIN_WS_PATH) {
    if (req.method !== 'POST') {
      sendJson(res, 405, { ok: false, error: 'METHOD_NOT_ALLOWED' })
      return true
    }
    if (!authorizePrivateControl(req, res, deps)) return true
    const closedCount = Math.max(0, deps.drainBrowserWebSockets?.() ?? 0)
    sendJson(res, 200, {
      ok: true,
      slot: deps.slot,
      closedCount,
    })
    return true
  }

  // POST /internal/v5/deploy/refresh-desired
  if (req.method !== 'POST') {
    sendJson(res, 405, { ok: false, error: 'METHOD_NOT_ALLOWED' })
    return true
  }
  if (!authorizePrivateControl(req, res, deps)) return true

  void (async () => {
    let snap = deps.desiredWatch?.current() ?? null
    if (deps.desiredWatch) {
      if (typeof deps.desiredWatch.refreshNow === 'function') {
        snap = await deps.desiredWatch.refreshNow()
      } else if (typeof deps.desiredWatch.pollNow === 'function') {
        await deps.desiredWatch.pollNow()
        snap = deps.desiredWatch.current()
      }
    }
    if (deps.onDesiredRefreshed) {
      await deps.onDesiredRefreshed()
    }
    const leadership = deps.getLeadership()
    sendJson(res, 200, {
      ok: true,
      slot: deps.slot,
      activeSlot: snap?.activeSlot ?? null,
      desiredLeaderSlot: snap?.desiredLeaderSlot ?? null,
      desiredControlSlot: snap?.desiredControlSlot ?? null,
      role: leadership.state,
      vipOwner: isVipOwned(deps),
    })
  })().catch((err) => {
    sendJson(res, 500, {
      ok: false,
      error: 'REFRESH_DESIRED_FAILED',
      message: err instanceof Error ? err.message : String(err),
    })
  })
  return true
}
