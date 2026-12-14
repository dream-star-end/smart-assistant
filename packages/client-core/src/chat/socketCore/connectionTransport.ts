import type { WebSocketLike } from '../../adapters'
import type { RefreshOutcome } from '../../types'
import type { OutboundMessageWire, OutboundWire } from '../frames'
import {
  KEEPALIVE_INTERVAL_MS,
  OFFLINE_LATCH_GRACE_MS,
  PROBE_TIMEOUT_KEEPALIVE_MS,
  PROBE_TIMEOUT_VISIBILITY_MS,
  SAFE_WS_BUFFER_BYTES,
  VISIBILITY_PROBE_GRACE_AFTER_OPEN_MS,
  VISIBILITY_RECONNECT_COOLDOWN_MS,
  WS_CLOSE_CODE_STALLED,
  backoffDelay,
  classifyClose,
  nextReconnectDelay,
  onopenSetInitialStatus,
} from '../pure'
import { clearAllDispatchWatchdogTimers } from '../socket/dispatchWatchdog'
import { sendHelloFrameOnSocket } from '../socket/snapshotSync'
import {
  attachFirstTextPaintProbe,
  createTextReplayProbe,
  prepareFirstTextPaint,
} from '../socket/pureHelpers'
import { bufferStampedFrameDuringDurableHydration } from './outboundFramePump'
import type { SocketCoreCtx } from './types'

function isHostExplicitlyOffline(ctx: SocketCoreCtx): boolean {
  if (ctx.host?.isOnline) return ctx.host.isOnline() === false
  if (ctx.host?.runtimeEnv) return ctx.host.runtimeEnv.isOnline() === false
  return false
}

function resolveHostSocketUrl(ctx: SocketCoreCtx): string | null {
  if (ctx.host?.resolveWsUrl) return ctx.host.resolveWsUrl()
  return null
}

// One-shot server offer, scoped to this browser instance and endpoint. Never
// replace a live socket for an upgrade. Do not persist credentials or cursors.
const offered = new WeakMap<SocketCoreCtx, string>()
const negotiated = new WeakMap<WebSocketLike, number>()

function handleIngress(ctx: SocketCoreCtx, ws: WebSocketLike, raw: unknown): boolean {
  const msg = raw as { type?: string; version?: number; generation?: number } | null
  if (msg?.type === 'sys.chat_offer') {
    if (msg.version === 1 && ctx.host?.runtimeEnv?.clientKind === 'web') {
      const url = resolveHostSocketUrl(ctx)
      if (url?.endsWith('/ws/user-chat-bridge')) offered.set(ctx, url)
    }
    return true
  }
  if (msg?.type !== 'sys.chat_reattach') return false
  const last = negotiated.get(ws)
  const gen = msg.generation
  if (last === undefined || gen === undefined || !Number.isSafeInteger(gen) || gen <= last) return true
  negotiated.set(ws, gen)
  // Only re-announce current subscriptions. Do not run onopen, retry the
  // offline queue, fabricate an ACK, or replay a pending client message.
  if (!sendHelloFrameOnSocket(ctx, true, undefined, gen)) {
    ws.close(4509, 'server_restart')
    return true
  }
  ctx.armSnapshotWatchdog()
  if (ctx.activeSessionId) ctx.reconcileSession(ctx.activeSessionId)
  return true
}

function instantiateHostSocket(
  ctx: SocketCoreCtx,
  url: string,
  token: string,
): WebSocketLike | null {
  if (ctx.host?.openWebSocket) return ctx.host.openWebSocket(url, ['bearer', token])
  if (ctx.host?.runtimeEnv) return ctx.host.runtimeEnv.createWebSocket(url, ['bearer', token])
  return null
}

export function safeWsSendOnSocket(ctx: SocketCoreCtx, data: string): boolean {
  const ws = ctx.ws
  if (!ws || ws.readyState !== 1) return false
  const buffered = typeof ws.bufferedAmount === 'number' ? ws.bufferedAmount : 0
  if (buffered >= SAFE_WS_BUFFER_BYTES) {
    try {
      ws.close(WS_CLOSE_CODE_STALLED, 'bufferedAmount exceeded')
    } catch (err) {
      void err
    }
    return false
  }
  try {
    ws.send(data)
    return true
  } catch (err) {
    void err
    try {
      ws.close(WS_CLOSE_CODE_STALLED, 'send failed')
    } catch (closeErr) {
      void closeErr
    }
    return false
  }
}

export function probeWsAliveOnSocket(
  ctx: SocketCoreCtx,
  ws: WebSocketLike,
  timeoutMs: number,
  label: string,
): void {
  if (!ws || ws.readyState !== 1 || ctx.ws !== ws || ctx.pendingPing) return
  ctx.pingNonce += 1
  const id = ctx.pingNonce
  if (!ctx.safeWsSend(JSON.stringify({ type: 'ping', id }))) return
  const timeoutId = setTimeout(() => {
    if (!ctx.pendingPing || ctx.pendingPing.id !== id) return
    ctx.pendingPing = null
    if (ctx.ws !== ws || ws.readyState !== 1) return
    const code = label === 'keepalive' ? 4001 : 4000
    try {
      ws.close(code, `${label} ping timeout`)
    } catch (err) {
      void err
    }
  }, timeoutMs)
  ctx.pendingPing = { id, ws, timeoutId, label }
}

export function clearReconnectTimersInSocket(ctx: SocketCoreCtx): void {
  if (ctx.reconnectTimer) {
    clearTimeout(ctx.reconnectTimer)
    ctx.reconnectTimer = null
  }
  if (ctx.reconnectCountdown) {
    clearInterval(ctx.reconnectCountdown)
    ctx.reconnectCountdown = null
  }
  if (ctx.backoffResetTimer) {
    clearTimeout(ctx.backoffResetTimer)
    ctx.backoffResetTimer = null
  }
}

export function cancelWsAuthRecoveryInSocket(ctx: SocketCoreCtx): void {
  if (ctx.wsAuthRetryTimer) clearTimeout(ctx.wsAuthRetryTimer)
  ctx.wsAuthRetryTimer = null
  ctx.wsAuthRefreshInFlight = false
}

function tearDownAuthInSocket(ctx: SocketCoreCtx, expectedEpoch: number): void {
  ctx.authEpoch += 1
  cancelWsAuthRecoveryInSocket(ctx)
  ctx.setProvisioningBanner(false)
  ctx.deps.onAuthExpired(expectedEpoch)
  ctx.setStatus('未连接', 'disconnected')
}

export function startWsAuthRecoveryInSocket(ctx: SocketCoreCtx): void {
  if (ctx.wsAuthRefreshInFlight) return
  ctx.wsAuthRefreshInFlight = true
  const socketEpoch = ctx.authEpoch
  const sessionEpoch = ctx.deps.getAuthEpoch()
  ctx.setStatus('会话续期中…', 'connecting')

  const attempt = async (): Promise<void> => {
    let outcome: RefreshOutcome
    try {
      outcome = await ctx.deps.silentRefresh(sessionEpoch)
    } catch {
      outcome = { kind: 'transient', epoch: sessionEpoch, retryAfterMs: 1_000 }
    }
    if (ctx.authEpoch !== socketEpoch || ctx.deps.getAuthEpoch() !== sessionEpoch) return
    if (outcome.kind === 'success') {
      ctx.wsAuthRefreshInFlight = false
      if (ctx.deps.getToken()) ctx.connect()
      return
    }
    if (outcome.kind === 'invalid') {
      ctx.wsAuthRefreshInFlight = false
      tearDownAuthInSocket(ctx, outcome.epoch)
      return
    }
    if (outcome.kind === 'stale') {
      ctx.wsAuthRefreshInFlight = false
      return
    }
    ctx.setStatus('会话续期中…', 'connecting')
    ctx.wsAuthRetryTimer = setTimeout(() => {
      ctx.wsAuthRetryTimer = null
      void attempt()
    }, Math.max(250, outcome.retryAfterMs))
  }
  void attempt()
}

function schedulePolicyReconnectInSocket(ctx: SocketCoreCtx, status: string): void {
  if (!ctx.deps.getToken()) return
  clearReconnectTimersInSocket(ctx)
  const delay = backoffDelay(ctx.reconnectAttempts)
  ctx.reconnectAttempts += 1
  ctx.policyReconnectUntilMs = Date.now() + delay
  let remaining = Math.ceil(delay / 1000)
  ctx.setStatus(`${status} · ${remaining} 秒后重试…`, 'disconnected')
  ctx.reconnectCountdown = setInterval(() => {
    remaining -= 1
    if (remaining > 0) {
      ctx.setStatus(`${status} · ${remaining} 秒后重试…`, 'disconnected')
    } else if (ctx.reconnectCountdown) {
      clearInterval(ctx.reconnectCountdown)
      ctx.reconnectCountdown = null
    }
  }, 1000)
  ctx.reconnectTimer = setTimeout(() => {
    ctx.policyReconnectUntilMs = 0
    ctx.connect()
  }, delay)
}

function armReconnectInFlightSafetyNet(ctx: SocketCoreCtx): void {
  if (ctx.reconnectInFlightTimer) clearTimeout(ctx.reconnectInFlightTimer)
  ctx.reconnectInFlightSet = new Set()
  for (const [id, s] of ctx.sessions) {
    if (s._sendingInFlight) ctx.reconnectInFlightSet.add(id)
  }
  if (ctx.reconnectInFlightSet.size === 0) {
    ctx.reconnectInFlightSet = null
    return
  }
  ctx.reconnectInFlightTimer = setTimeout(() => {
    ctx.reconnectInFlightTimer = null
    const snapped = ctx.reconnectInFlightSet
    ctx.reconnectInFlightSet = null
    if (!snapped) return
    const stillWaiting = [...snapped].some((sessId) => ctx.sessions.get(sessId)?._sendingInFlight)
    if (!stillWaiting) {
      ctx.dismissStaleRestoreBanner()
      if (ctx.statusCls !== 'connected' && ctx.ws?.readyState === 1) {
        const [label, cls] = onopenSetInitialStatus(ctx.countTransportPendingOfflineItems())
        ctx.setStatus(label, cls)
      }
      return
    }
    if (ctx.statusCls !== 'connected') {
      ctx.restoreBannerOwners = new Set(
        [...snapped].filter((sessId) => ctx.sessions.get(sessId)?._sendingInFlight),
      )
      ctx.setStatus('正在恢复上一轮…', 'connecting')
    }
  }, 30_000)
}

function refreshOpenGoalsAndStudio(ctx: SocketCoreCtx): void {
  const goalRefreshSessions = new Set<string>()
  if (ctx.activeSessionId) goalRefreshSessions.add(ctx.activeSessionId)
  for (const sessId of ctx.reconnectInFlightSet ?? []) goalRefreshSessions.add(sessId)
  for (const sessId of goalRefreshSessions) {
    try {
      void Promise.resolve(ctx.deps.syncGoalState?.(sessId)).catch((err) => {
        void err
      })
    } catch (err) {
      void err
    }
  }
  try {
    ctx.host?.onStudioPush?.(null)
  } catch (err) {
    void err
  }
  try {
    ctx.host?.onAssistantInflightPush?.(null)
  } catch (err) {
    void err
  }
}

function handleSocketOpen(ctx: SocketCoreCtx): void {
  const reconnected = ctx.everOpened
  ctx.isBrowserOnline = true
  ctx.pendingBrowserOfflineAt = 0
  ctx.everOpened = true
  ctx.lastOpenAtMs = Date.now()
  if (ctx.reconnectCountdown) {
    clearInterval(ctx.reconnectCountdown)
    ctx.reconnectCountdown = null
  }
  ctx.setProvisioningBanner(false)
  const [lbl, cls] = onopenSetInitialStatus(ctx.countTransportPendingOfflineItems())
  ctx.setStatus(lbl, cls)

  armReconnectInFlightSafetyNet(ctx)
  try {
    ctx.sendHelloFrame()
  } catch (err) {
    void err
  }
  ctx.armSnapshotWatchdog()
  ctx.contextCompact.flushAbandonedModelSwitches()
  ctx.flushAllRepoBinds()
  refreshOpenGoalsAndStudio(ctx)

  if (reconnected && ctx.activeSessionId) ctx.reconcileSession(ctx.activeSessionId)
  ctx.scheduleNotify()
}

function handleSocketMessage(ctx: SocketCoreCtx, ws: WebSocketLike, ev: { data: unknown }): void {
  if (ctx.ws !== ws) return
  let f: OutboundWire
  try {
    f = JSON.parse(String(ev.data)) as OutboundWire
  } catch {
    return
  }
  if (handleIngress(ctx, ws, f)) return
  if (f.type === 'pong') {
    if (
      ctx.pendingPing &&
      ctx.pendingPing.ws === ws &&
      ctx.pendingPing.id === (f as { id?: number }).id
    ) {
      clearTimeout(ctx.pendingPing.timeoutId)
      ctx.pendingPing = null
    }
    return
  }
  const stamped = f as { peer?: { id?: unknown }; frameSeq?: unknown }
  if (typeof stamped.peer?.id === 'string' && typeof stamped.frameSeq === 'number') {
    ctx.snapshotAckAt.set(stamped.peer.id, Date.now())
  }
  if (bufferStampedFrameDuringDurableHydration(ctx, f)) return

  const firstTextPaint =
    f.type === 'outbound.message'
      ? prepareFirstTextPaint(ctx.sessions, ctx.firstTextPaintTraceIds, f as OutboundMessageWire)
      : null
  const replayProbe =
    f.type === 'outbound.message'
      ? createTextReplayProbe(
          ctx.sessions,
          () => ctx.offlineQueue.length,
          f as OutboundMessageWire,
        )
      : null
  ctx.pendingImmediateNotify = false
  let dispatched = false
  try {
    ctx.dispatch(f)
    dispatched = true
  } catch (err) {
    void err
  }
  const immediateNotify = dispatched && ctx.pendingImmediateNotify
  ctx.pendingImmediateNotify = false
  if (dispatched && firstTextPaint) {
    attachFirstTextPaintProbe(ctx.sessions, ctx.firstTextPaintTraceIds, firstTextPaint)
  }
  if (dispatched && replayProbe && replayProbe.unchanged()) return
  ctx.scheduleNotify(immediateNotify ? { immediate: true } : undefined)
}

function scheduleStandardReconnectOnClose(
  ctx: SocketCoreCtx,
  decision: ReturnType<typeof classifyClose>,
): void {
  clearReconnectTimersInSocket(ctx)
  if (!ctx.deps.getToken()) return
  if (ctx.pendingBrowserOfflineAt > 0) {
    const elapsed = Date.now() - ctx.pendingBrowserOfflineAt
    const stillOffline = isHostExplicitlyOffline(ctx)
    ctx.pendingBrowserOfflineAt = 0
    if (stillOffline || elapsed <= OFFLINE_LATCH_GRACE_MS) ctx.isBrowserOnline = false
  }
  if (!ctx.isBrowserOnline) {
    ctx.setStatus('离线', 'disconnected')
    return
  }
  ctx.setProvisioningBanner(decision.provisioning)
  const { delay, nextAttempts } = nextReconnectDelay(decision, ctx.reconnectAttempts)
  ctx.reconnectAttempts = nextAttempts
  const label = decision.closeReasonLabel
  const bannerCls = ctx.everOpened ? 'disconnected' : 'connecting'
  if (delay >= 4000) {
    let remaining = Math.ceil(delay / 1000)
    const render = () => {
      const prefix = label
        ? `${label} · ${remaining} 秒后重试…`
        : ctx.everOpened
          ? `${remaining} 秒后重连…`
          : `连接中… · ${remaining} 秒后重试`
      ctx.setStatus(prefix, bannerCls)
    }
    render()
    ctx.reconnectCountdown = setInterval(() => {
      remaining -= 1
      if (remaining > 0) render()
      else if (ctx.reconnectCountdown) {
        clearInterval(ctx.reconnectCountdown)
        ctx.reconnectCountdown = null
      }
    }, 1000)
  } else if (label) {
    ctx.setStatus(label, 'connecting')
  } else if (!ctx.everOpened) {
    ctx.setStatus('连接中…', 'connecting')
  }
  ctx.reconnectTimer = setTimeout(() => ctx.connect(), delay)
  ctx.scheduleNotify()
}

function handleSocketClose(
  ctx: SocketCoreCtx,
  ws: WebSocketLike,
  e: { code?: number; reason?: string },
): void {
  if (ctx.keepAliveTimer) {
    clearInterval(ctx.keepAliveTimer)
    ctx.keepAliveTimer = null
  }
  if (ctx.pendingPing && ctx.pendingPing.ws === ws) {
    clearTimeout(ctx.pendingPing.timeoutId)
    ctx.pendingPing = null
  }
  if (ctx.ws !== ws) return

  ctx.relayReady = false
  if (ctx.backoffResetTimer) {
    clearTimeout(ctx.backoffResetTimer)
    ctx.backoffResetTimer = null
  }
  ctx.masterOwnsAutomaticRecovery = false
  ctx.helloSentAt.clear()
  ctx.resetControlsForReplay()
  if (ctx.reconnectInFlightTimer) {
    clearTimeout(ctx.reconnectInFlightTimer)
    ctx.reconnectInFlightTimer = null
    ctx.reconnectInFlightSet = null
  }
  if (ctx.everOpened) ctx.setStatus('已断线', 'disconnected')
  else ctx.setStatus('连接中…', 'connecting')
  ctx.resetUnadmittedDispatchesForReplay()

  const decision = classifyClose(e.code ?? 1006, e.reason ?? '')
  for (const sessId of new Set(ctx.offlineQueue.map((item) => item.sessId))) {
    ctx.deps.persistSession?.(sessId)
  }

  if (decision.action === 'policy' && decision.policy) {
    ctx.setProvisioningBanner(false)
    const policyText = decision.policy.toast.replace(/[。.]$/, '')
    ctx.setStatus(policyText, 'disconnected')
    if (decision.policy.billing) ctx.deps.refreshBalance?.()
    schedulePolicyReconnectInSocket(ctx, policyText)
    ctx.scheduleNotify()
    return
  }
  if (decision.action === 'auth_1008') {
    if (ctx.deps.getToken()) startWsAuthRecoveryInSocket(ctx)
    else tearDownAuthInSocket(ctx, ctx.deps.getAuthEpoch())
    return
  }
  scheduleStandardReconnectOnClose(ctx, decision)
}

export function openSocketConnection(ctx: SocketCoreCtx): void {
  const token = ctx.deps.getToken()
  if (!token || !ctx.gateReady || !ctx.laneReady || ctx.wsAuthRefreshInFlight) {
    return
  }
  if (ctx.ws && ctx.ws.readyState < 2) return
  if (!ctx.isBrowserOnline) {
    ctx.setStatus('离线', 'disconnected')
    return
  }
  const url = resolveHostSocketUrl(ctx)
  if (!url || (!ctx.host?.openWebSocket && !ctx.host?.runtimeEnv)) {
    ctx.setStatus('未连接', 'disconnected')
    return
  }
  ctx.setStatus('连接中…', 'connecting')
  ctx.relayReady = false
  ctx.masterOwnsAutomaticRecovery = false
  ctx.subscribedSessions.clear()
  ctx.helloSentAt.clear()
  let ws: WebSocketLike | null
  try {
    const upgrade = offered.get(ctx) === url
    offered.delete(ctx)
    ws = instantiateHostSocket(ctx, upgrade ? url + '?ingress=1' : url, token)
    if (ws && upgrade) negotiated.set(ws, 0)
  } catch {
    ctx.setStatus('连接失败', 'disconnected')
    return
  }
  if (!ws) {
    ctx.setStatus('未连接', 'disconnected')
    return
  }
  ctx.ws = ws
  ws.onopen = () => handleSocketOpen(ctx)
  if (ctx.keepAliveTimer) clearInterval(ctx.keepAliveTimer)
  ctx.keepAliveTimer = setInterval(() => {
    probeWsAliveOnSocket(ctx, ws, PROBE_TIMEOUT_KEEPALIVE_MS, 'keepalive')
  }, KEEPALIVE_INTERVAL_MS)
  ws.onmessage = (ev) => handleSocketMessage(ctx, ws, ev)
  ws.onerror = () => {
    /* close event provides code & reason */
  }
  ws.onclose = (e) => handleSocketClose(ctx, ws, e)
}

export function teardownSocketOnStop(ctx: SocketCoreCtx): void {
  ctx.authEpoch += 1
  ctx.lifecycleEpoch += 1
  cancelWsAuthRecoveryInSocket(ctx)
  ctx.resetUnadmittedDispatchesForReplay()
  ctx.contextCompact.rejectPendingModelSwitches('连接已断开，未切换模型', true)
  clearReconnectTimersInSocket(ctx)
  ctx.policyReconnectUntilMs = 0
  if (ctx.pendingPing) {
    clearTimeout(ctx.pendingPing.timeoutId)
    ctx.pendingPing = null
  }
  if (ctx.keepAliveTimer) {
    clearInterval(ctx.keepAliveTimer)
    ctx.keepAliveTimer = null
  }
  if (ctx.reconnectInFlightTimer) {
    clearTimeout(ctx.reconnectInFlightTimer)
    ctx.reconnectInFlightTimer = null
  }
  if (ctx.snapshotWatchTimer) {
    clearTimeout(ctx.snapshotWatchTimer)
    ctx.snapshotWatchTimer = null
  }
  ctx.clearNotifyTimers()
  ctx.resetNotifyFlags()
  for (const t of ctx.tapeCommitFinalTimers.values()) clearTimeout(t)
  ctx.tapeCommitFinalTimers.clear()
  ctx.durableLiveJournalCheckpoints.clear()
  ctx.durableHydrationStates.clear()
  ctx.durableHydrationTails.clear()
  ctx.snapshotHttpInFlight.clear()
  ctx.swarmResyncInFlight.clear()
  ctx.restoreBannerOwners = null
  ctx.automaticRecoveryPending.clear()
  for (const pending of ctx.pendingRecoveryErrors.values()) clearTimeout(pending.timer)
  ctx.pendingRecoveryErrors.clear()
  for (const state of ctx.unpublishedTapeRetries.values()) {
    if (state.timer) clearTimeout(state.timer)
  }
  ctx.unpublishedTapeRetries.clear()
  ctx.degradedJournalRetries.clearAll()
  for (const t of ctx.controlPersistRetryTimers.values()) clearTimeout(t)
  ctx.controlPersistRetryTimers.clear()
  clearAllDispatchWatchdogTimers(ctx)
  ctx.metaTracker.clearAllStopTimers()
  ctx.everOpened = false
  ctx.lastOpenAtMs = 0
  const ws = ctx.ws
  ctx.ws = null
  try {
    ws?.close(1000, 'client stop')
  } catch (err) {
    void err
  }
}

export function setGateReadyOnSocket(ctx: SocketCoreCtx, ready: boolean): void {
  const was = ctx.gateReady
  ctx.gateReady = ready
  if (ready && !was) ctx.connect()
  if (!ready && was) {
    ctx.resetUnadmittedDispatchesForReplay()
    clearReconnectTimersInSocket(ctx)
    if (ctx.keepAliveTimer) {
      clearInterval(ctx.keepAliveTimer)
      ctx.keepAliveTimer = null
    }
    if (ctx.pendingPing) {
      clearTimeout(ctx.pendingPing.timeoutId)
      ctx.pendingPing = null
    }
    const ws = ctx.ws
    ctx.ws = null
    try {
      ws?.close(1000, 'gate closed')
    } catch (err) {
      void err
    }
    ctx.setStatus('未连接', 'disconnected')
  }
}

export function retryConnectNowFlow(ctx: SocketCoreCtx, label = '重新连接中…'): boolean {
  if (!ctx.deps.getToken() || ctx.wsAuthRefreshInFlight) return false
  if (ctx.ws && ctx.ws.readyState < 2) return false
  if (isHostExplicitlyOffline(ctx)) {
    ctx.isBrowserOnline = false
    ctx.setStatus('离线', 'disconnected')
    return false
  }
  ctx.isBrowserOnline = true
  ctx.pendingBrowserOfflineAt = 0
  ctx.reconnectAttempts = 0
  ctx.policyReconnectUntilMs = 0
  clearReconnectTimersInSocket(ctx)
  ctx.setStatus(label, 'connecting')
  ctx.connect()
  return true
}

export function notifyNetworkOfflineFlow(ctx: SocketCoreCtx): void {
  if (!ctx.isBrowserOnline) return
  if (ctx.ws && ctx.ws.readyState === 1) {
    ctx.pendingBrowserOfflineAt = Date.now()
    return
  }
  ctx.isBrowserOnline = false
  clearReconnectTimersInSocket(ctx)
  ctx.setProvisioningBanner(false)
  ctx.setStatus('离线', 'disconnected')
}

export function notifyNetworkOnlineFlow(ctx: SocketCoreCtx): void {
  ctx.pendingBrowserOfflineAt = 0
  ctx.isBrowserOnline = true
  if (!ctx.deps.getToken() || ctx.wsAuthRefreshInFlight) return
  ctx.reconnectAttempts = 0
  ctx.policyReconnectUntilMs = 0
  clearReconnectTimersInSocket(ctx)
  ctx.armSnapshotWatchdog()
  if (ctx.ws && ctx.ws.readyState < 2) return
  ctx.connect()
}

export function notifyTabVisibleFlow(ctx: SocketCoreCtx): void {
  if (!ctx.deps.getToken() || !ctx.isBrowserOnline || ctx.wsAuthRefreshInFlight) return
  ctx.armSnapshotWatchdog()
  if (!ctx.ws || ctx.ws.readyState >= 2) {
    const now = Date.now()
    if (ctx.policyReconnectUntilMs > now) return
    if (now - ctx.lastVisibilityReconnectAt < VISIBILITY_RECONNECT_COOLDOWN_MS) return
    ctx.lastVisibilityReconnectAt = now
    clearReconnectTimersInSocket(ctx)
    ctx.connect()
    return
  }
  const openedAgo =
    ctx.lastOpenAtMs > 0 ? Date.now() - ctx.lastOpenAtMs : Number.POSITIVE_INFINITY
  if (
    openedAgo >= VISIBILITY_PROBE_GRACE_AFTER_OPEN_MS &&
    !ctx.contextCompact.hasPendingModelSwitches()
  ) {
    probeWsAliveOnSocket(ctx, ctx.ws, PROBE_TIMEOUT_VISIBILITY_MS, 'visibility')
  }
}
