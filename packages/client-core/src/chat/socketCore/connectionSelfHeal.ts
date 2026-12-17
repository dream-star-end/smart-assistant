import type { WebSocketLike } from '../../adapters'
import {
  PROBE_TIMEOUT_VISIBILITY_MS,
  VISIBILITY_PROBE_GRACE_AFTER_OPEN_MS,
  VISIBILITY_RECONNECT_COOLDOWN_MS,
  WS_CLOSE_CODE_STALLED,
  classifyClose,
} from '../pure'
import type { PendingPingState, SocketCoreCtx } from './types'

/**
 * Bounded handshake timeout for sockets stuck in `readyState === 0` (CONNECTING),
 * e.g. when mobile/desktop browsers suspend during TCP/TLS/WS upgrade without firing `onclose`.
 * Strictly > `SNAPSHOT_ACK_TIMEOUT_MS` (8s) so HTTP snapshot fallback timing stays deterministic.
 */
// limit-registered: client.ws.connect_handshake_timeout_ms
export const WS_CONNECT_HANDSHAKE_TIMEOUT_MS = 15_000

/**
 * Threshold after which a socket still in `readyState === 0` (CONNECTING) when the tab returns
 * to foreground is considered stale and force-rebuilt instead of being silently skipped.
 */
// limit-registered: client.ws.stale_connecting_visibility_ms
export const WS_STALE_CONNECTING_VISIBILITY_MS = 5_000

/** App-level close code for bounded CONNECTING handshake watchdog timeout. */
export const WS_CLOSE_CODE_CONNECT_TIMEOUT = 4002

interface ConnectWatchdogState {
  ws: WebSocketLike
  startedAtMs: number
  timer: ReturnType<typeof setTimeout> | null
}

const connectWatchdogs = new WeakMap<SocketCoreCtx, ConnectWatchdogState>()
const pendingPingDeadlines = new WeakMap<PendingPingState, number>()

export interface TransportSelfHealHooks {
  resolveUrl: (ctx: SocketCoreCtx) => string | null
  clearReconnectTimers: (ctx: SocketCoreCtx) => void
  forgetIngress: (ws: WebSocketLike | null) => void
  startAuthRecovery: (ctx: SocketCoreCtx) => void
  scheduleStandardReconnect: (
    ctx: SocketCoreCtx,
    decision: ReturnType<typeof classifyClose>,
  ) => void
}

export function isHostExplicitlyOffline(ctx: SocketCoreCtx): boolean {
  if (ctx.host?.isOnline) return ctx.host.isOnline() === false
  if (ctx.host?.runtimeEnv) return ctx.host.runtimeEnv.isOnline() === false
  return false
}

/**
 * Re-probe host online state on foreground resume instead of blindly trusting a latched
 * `isBrowserOnline = false` (e.g. device slept after `offline` and woke without emitting `online`).
 * Returns `true` when the host is online (or does not report offline), `false` when still offline.
 */
export function reconcileBrowserOnlineOnVisible(ctx: SocketCoreCtx): boolean {
  if (isHostExplicitlyOffline(ctx)) {
    ctx.isBrowserOnline = false
    if (!ctx.ws || ctx.ws.readyState >= 2) {
      ctx.setStatus('离线', 'disconnected')
    }
    return false
  }
  if (!ctx.isBrowserOnline) {
    ctx.isBrowserOnline = true
    ctx.pendingBrowserOfflineAt = 0
    ctx.reconnectAttempts = 0
    ctx.policyReconnectUntilMs = 0
    ctx.scheduleNotify()
  }
  return true
}

/**
 * True when an authenticated, ready, online socket is temporarily missing an in-memory access
 * token and should proactively trigger `silentRefresh` instead of silently abandoning reconnection.
 */
export function canAttemptMissingTokenAuthRecovery(ctx: SocketCoreCtx): boolean {
  return (
    ctx.gateReady &&
    ctx.laneReady &&
    ctx.isBrowserOnline &&
    !ctx.wsAuthRefreshInFlight &&
    ctx.deps.getAuthEpoch() >= 0
  )
}

export function detachSocketHandlers(ws: WebSocketLike): void {
  ws.onopen = null
  ws.onmessage = null
  ws.onerror = null
  ws.onclose = null
}

export function clearConnectHandshakeWatchdog(ctx: SocketCoreCtx, onlyWs?: WebSocketLike): void {
  const entry = connectWatchdogs.get(ctx)
  if (!entry) return
  if (onlyWs && entry.ws !== onlyWs) return
  if (entry.timer) clearTimeout(entry.timer)
  connectWatchdogs.delete(ctx)
}

export function armConnectHandshakeWatchdog(
  ctx: SocketCoreCtx,
  ws: WebSocketLike,
  onTimeout: (timedOutWs: WebSocketLike) => void,
  timeoutMs = WS_CONNECT_HANDSHAKE_TIMEOUT_MS,
): void {
  clearConnectHandshakeWatchdog(ctx)
  const entry: ConnectWatchdogState = {
    ws,
    startedAtMs: Date.now(),
    timer: null,
  }
  entry.timer = setTimeout(() => {
    const current = connectWatchdogs.get(ctx)
    if (current !== entry) return
    connectWatchdogs.delete(ctx)
    if (ctx.ws !== ws || ws.readyState !== 0) return
    onTimeout(ws)
  }, timeoutMs)
  connectWatchdogs.set(ctx, entry)
}

export function isConnectingSocketStale(
  ctx: SocketCoreCtx,
  ws: WebSocketLike,
  now: number,
  staleThresholdMs = WS_STALE_CONNECTING_VISIBILITY_MS,
): boolean {
  if (ws.readyState !== 0) return false
  const entry = connectWatchdogs.get(ctx)
  if (!entry || entry.ws !== ws) return true
  return now - entry.startedAtMs >= staleThresholdMs
}

export function hasReconnectChainPending(ctx: SocketCoreCtx): boolean {
  return Boolean(
    ctx.reconnectTimer ||
      ctx.wsAuthRefreshInFlight ||
      (ctx.ws && ctx.ws.readyState < 2),
  )
}

export function teardownStaleConnectingSocket(
  ctx: SocketCoreCtx,
  ws: WebSocketLike,
  forgetIngress: (ws: WebSocketLike | null) => void,
  closeReason = 'visibility stale connecting',
): void {
  clearConnectHandshakeWatchdog(ctx, ws)
  forgetIngress(ws)
  if (ctx.pendingPing && ctx.pendingPing.ws === ws) {
    clearTimeout(ctx.pendingPing.timeoutId)
    ctx.pendingPing = null
  }
  detachSocketHandlers(ws)
  if (ctx.ws === ws) {
    if (ctx.keepAliveTimer) {
      clearInterval(ctx.keepAliveTimer)
      ctx.keepAliveTimer = null
    }
    if (ctx.backoffResetTimer) {
      clearTimeout(ctx.backoffResetTimer)
      ctx.backoffResetTimer = null
    }
    ctx.ws = null
    ctx.relayReady = false
    ctx.masterOwnsAutomaticRecovery = false
    ctx.helloSentAt.clear()
    ctx.resetControlsForReplay()
    ctx.resetUnadmittedDispatchesForReplay()
  }
  try {
    ws.close(WS_CLOSE_CODE_STALLED, closeReason)
  } catch {
    // best-effort: socket state is already detached and queued for replay
  }
}

export function forceCloseTimedOutHandshake(
  ctx: SocketCoreCtx,
  ws: WebSocketLike,
  onSyntheticClose: (
    ctx: SocketCoreCtx,
    targetWs: WebSocketLike,
    ev: { code: number; reason: string },
  ) => void,
): void {
  if (ctx.ws !== ws || ws.readyState !== 0) return
  detachSocketHandlers(ws)
  try {
    ws.close(WS_CLOSE_CODE_CONNECT_TIMEOUT, 'connect handshake timeout')
  } catch {
    // best-effort: synthetic close drives recovery even if the transport is gone
  }
  onSyntheticClose(ctx, ws, {
    code: WS_CLOSE_CODE_CONNECT_TIMEOUT,
    reason: 'connect handshake timeout',
  })
  if (ctx.ws === ws) ctx.ws = null
}

function closeOnPingTimeout(
  ctx: SocketCoreCtx,
  id: number,
  ws: WebSocketLike,
  label: string,
): void {
  if (!ctx.pendingPing || ctx.pendingPing.id !== id) return
  ctx.pendingPing = null
  if (ctx.ws !== ws || ws.readyState !== 1) return
  const code = label === 'keepalive' ? 4001 : 4000
  try {
    ws.close(code, `${label} ping timeout`)
  } catch {
    // best-effort: the socket may close between the state check and the ping timeout
  }
}

/**
 * Sends a liveness ping, or—when a slower `keepalive` ping is already in flight on the same
 * socket—accelerates its deadline to `timeoutMs` and upgrades its close label so dead links
 * are detected promptly on tab resume without sending a duplicate frame.
 */
export function runProbeWsAliveOnSocket(
  ctx: SocketCoreCtx,
  ws: WebSocketLike,
  timeoutMs: number,
  label: string,
): void {
  if (!ws || ws.readyState !== 1 || ctx.ws !== ws) return
  if (ctx.pendingPing) {
    if (ctx.pendingPing.ws !== ws) {
      clearTimeout(ctx.pendingPing.timeoutId)
      ctx.pendingPing = null
    } else {
      const existing = ctx.pendingPing
      const now = Date.now()
      const existingDeadline = pendingPingDeadlines.get(existing) ?? Number.POSITIVE_INFINITY
      const requestedDeadline = now + timeoutMs
      const upgradeFromKeepalive = existing.label === 'keepalive' && label !== 'keepalive'
      if (requestedDeadline >= existingDeadline && !upgradeFromKeepalive) return

      clearTimeout(existing.timeoutId)
      const effectiveDeadline = Math.min(existingDeadline, requestedDeadline)
      const remainingMs = Math.max(0, effectiveDeadline - now)
      const effectiveLabel =
        upgradeFromKeepalive || requestedDeadline < existingDeadline ? label : existing.label
      const pingId = existing.id
      const timeoutId = setTimeout(() => {
        closeOnPingTimeout(ctx, pingId, ws, effectiveLabel)
      }, remainingMs)
      const updated: PendingPingState = { id: pingId, ws, timeoutId, label: effectiveLabel }
      ctx.pendingPing = updated
      pendingPingDeadlines.set(updated, effectiveDeadline)
      return
    }
  }
  ctx.pingNonce += 1
  const id = ctx.pingNonce
  if (!ctx.safeWsSend(JSON.stringify({ type: 'ping', id }))) return
  const timeoutId = setTimeout(() => {
    closeOnPingTimeout(ctx, id, ws, label)
  }, timeoutMs)
  const pending: PendingPingState = { id, ws, timeoutId, label }
  ctx.pendingPing = pending
  pendingPingDeadlines.set(pending, Date.now() + timeoutMs)
}

function ensureReconnectChainAfterConnect(
  ctx: SocketCoreCtx,
  hooks: TransportSelfHealHooks,
  reason: string,
): void {
  if (
    !hasReconnectChainPending(ctx) &&
    ctx.gateReady &&
    ctx.laneReady &&
    ctx.isBrowserOnline &&
    hooks.resolveUrl(ctx) !== null &&
    Boolean(ctx.host?.openWebSocket || ctx.host?.runtimeEnv)
  ) {
    hooks.scheduleStandardReconnect(ctx, classifyClose(1006, reason))
  }
}

export function runRetryConnectNowFlow(
  ctx: SocketCoreCtx,
  label: string,
  hooks: TransportSelfHealHooks,
): boolean {
  if (ctx.wsAuthRefreshInFlight) return false
  const staleConnecting =
    ctx.ws !== null && ctx.ws.readyState === 0 && isConnectingSocketStale(ctx, ctx.ws, Date.now())
  if (ctx.ws && ctx.ws.readyState < 2 && !staleConnecting) return false
  if (isHostExplicitlyOffline(ctx)) {
    ctx.isBrowserOnline = false
    ctx.setStatus('离线', 'disconnected')
    return false
  }
  ctx.isBrowserOnline = true
  ctx.pendingBrowserOfflineAt = 0
  if (staleConnecting && ctx.ws) {
    teardownStaleConnectingSocket(ctx, ctx.ws, hooks.forgetIngress, 'manual stale connecting')
  }
  if (!ctx.deps.getToken()) {
    if (canAttemptMissingTokenAuthRecovery(ctx)) {
      ctx.reconnectAttempts = 0
      ctx.policyReconnectUntilMs = 0
      hooks.startAuthRecovery(ctx)
      return true
    }
    return false
  }
  ctx.reconnectAttempts = 0
  ctx.policyReconnectUntilMs = 0
  ctx.setStatus(label, 'connecting')
  ctx.connect()
  ensureReconnectChainAfterConnect(ctx, hooks, 'manual_connect_retry')
  return true
}

export function runNotifyNetworkOfflineFlow(
  ctx: SocketCoreCtx,
  clearReconnectTimers: (ctx: SocketCoreCtx) => void,
): void {
  if (!ctx.isBrowserOnline) return
  if (ctx.ws && ctx.ws.readyState === 1) {
    ctx.pendingBrowserOfflineAt = Date.now()
    return
  }
  ctx.isBrowserOnline = false
  clearReconnectTimers(ctx)
  ctx.setProvisioningBanner(false)
  ctx.setStatus('离线', 'disconnected')
}

export function runNotifyNetworkOnlineFlow(
  ctx: SocketCoreCtx,
  hooks: TransportSelfHealHooks,
): void {
  ctx.pendingBrowserOfflineAt = 0
  ctx.isBrowserOnline = true
  if (ctx.wsAuthRefreshInFlight) return
  ctx.armSnapshotWatchdog()
  const staleConnecting =
    ctx.ws !== null && ctx.ws.readyState === 0 && isConnectingSocketStale(ctx, ctx.ws, Date.now())
  if (ctx.ws && ctx.ws.readyState < 2 && !staleConnecting) return
  if (staleConnecting && ctx.ws) {
    teardownStaleConnectingSocket(ctx, ctx.ws, hooks.forgetIngress, 'online stale connecting')
  }
  if (!ctx.deps.getToken()) {
    if (canAttemptMissingTokenAuthRecovery(ctx)) hooks.startAuthRecovery(ctx)
    return
  }
  ctx.reconnectAttempts = 0
  ctx.policyReconnectUntilMs = 0
  ctx.connect()
  ensureReconnectChainAfterConnect(ctx, hooks, 'online_connect_retry')
}

export function runNotifyTabVisibleFlow(
  ctx: SocketCoreCtx,
  hooks: TransportSelfHealHooks,
): void {
  if (ctx.wsAuthRefreshInFlight) return
  if (!reconcileBrowserOnlineOnVisible(ctx)) return
  ctx.armSnapshotWatchdog()
  const now = Date.now()
  const staleConnecting =
    ctx.ws !== null && ctx.ws.readyState === 0 && isConnectingSocketStale(ctx, ctx.ws, now)
  if (!ctx.ws || ctx.ws.readyState >= 2 || staleConnecting) {
    if (!ctx.deps.getToken()) {
      if (staleConnecting && ctx.ws) {
        teardownStaleConnectingSocket(ctx, ctx.ws, hooks.forgetIngress)
      }
      if (canAttemptMissingTokenAuthRecovery(ctx)) hooks.startAuthRecovery(ctx)
      return
    }
    if (ctx.policyReconnectUntilMs > now) return
    if (
      ctx.lastVisibilityReconnectAt > 0 &&
      now - ctx.lastVisibilityReconnectAt < VISIBILITY_RECONNECT_COOLDOWN_MS
    ) {
      return
    }
    ctx.lastVisibilityReconnectAt = now
    if (staleConnecting && ctx.ws) {
      teardownStaleConnectingSocket(ctx, ctx.ws, hooks.forgetIngress)
    }
    ctx.connect()
    ensureReconnectChainAfterConnect(ctx, hooks, 'visibility_connect_retry')
    return
  }
  if (ctx.ws.readyState === 0) return
  const openedAgo =
    ctx.lastOpenAtMs > 0 ? now - ctx.lastOpenAtMs : Number.POSITIVE_INFINITY
  if (
    openedAgo >= VISIBILITY_PROBE_GRACE_AFTER_OPEN_MS &&
    !ctx.contextCompact.hasPendingModelSwitches()
  ) {
    runProbeWsAliveOnSocket(ctx, ctx.ws, PROBE_TIMEOUT_VISIBILITY_MS, 'visibility')
  }
}
