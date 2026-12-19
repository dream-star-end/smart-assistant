import type { WebSocketLike } from '../../adapters'
import type { RefreshOutcome } from '../../types'
import type { OutboundMessageWire, OutboundWire } from '../frames'
import {
  KEEPALIVE_INTERVAL_MS,
  OFFLINE_LATCH_GRACE_MS,
  PROBE_TIMEOUT_KEEPALIVE_MS,
  SAFE_WS_BUFFER_BYTES,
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
import {
  type TransportSelfHealHooks,
  armConnectHandshakeWatchdog,
  canAttemptMissingTokenAuthRecovery,
  clearConnectHandshakeWatchdog,
  forceCloseTimedOutHandshake,
  hasReconnectChainPending,
  isHostExplicitlyOffline,
  runNotifyNetworkOfflineFlow,
  runNotifyNetworkOnlineFlow,
  runNotifyTabVisibleFlow,
  runProbeWsAliveOnSocket,
  runRetryConnectNowFlow,
} from './connectionSelfHeal'
import { bufferStampedFrameDuringDurableHydration } from './outboundFramePump'
import type { SocketCoreCtx } from './types'

function resolveHostSocketUrl(ctx: SocketCoreCtx): string | null {
  if (ctx.host?.resolveWsUrl) return ctx.host.resolveWsUrl()
  return null
}

// One-shot server offer, scoped to this browser instance and endpoint. Never
// replace a live socket for an upgrade. Do not persist credentials or cursors.
const offered = new WeakMap<SocketCoreCtx, string>()
type Ingress = {
  url: string
  authEpoch: number
  sessionEpoch: number
  attached: number
  challenged: number
  proof: WebSocketLike | null
}
const negotiated = new WeakMap<WebSocketLike, Ingress>()

function forgetIngress(ws: WebSocketLike | null): void {
  if (!ws) return
  const state = negotiated.get(ws)
  negotiated.delete(ws)
  try { state?.proof?.close(1000) } catch { /* transport is already gone */ }
}

function currentIngress(ctx: SocketCoreCtx, ws: WebSocketLike, state: Ingress): boolean {
  return ctx.ws === ws && ws.readyState === 1 && negotiated.get(ws) === state &&
    ctx.authEpoch === state.authEpoch && ctx.deps.getAuthEpoch() === state.sessionEpoch &&
    ctx.host?.runtimeEnv?.clientKind === 'web' && resolveHostSocketUrl(ctx) === state.url
}

function splitUrlParts(raw: string): { base: string; query: string; hash: string } {
  const hashIdx = raw.indexOf('#')
  const beforeHash = hashIdx >= 0 ? raw.slice(0, hashIdx) : raw
  const hash = hashIdx >= 0 ? raw.slice(hashIdx) : ''
  const queryIdx = beforeHash.indexOf('?')
  const base = queryIdx >= 0 ? beforeHash.slice(0, queryIdx) : beforeHash
  const query = queryIdx >= 0 ? beforeHash.slice(queryIdx + 1) : ''
  return { base, query, hash }
}

function isUserChatBridgeUrl(raw: string): boolean {
  return splitUrlParts(raw).base.endsWith('/ws/user-chat-bridge')
}

function buildUserChatRenewUrl(raw: string): string {
  const { base } = splitUrlParts(raw)
  return base.replace(/\/ws\/user-chat-bridge$/, '/ws/user-chat-renew')
}

function buildIngressUpgradeUrl(raw: string): string {
  const { base, query, hash } = splitUrlParts(raw)
  const params = query
    ? query.split('&').filter((pair) => pair.length > 0 && pair.split('=')[0] !== 'ingress')
    : []
  params.push('ingress=1')
  return `${base}?${params.join('&')}${hash}`
}

async function renewIngress(
  ctx: SocketCoreCtx, ws: WebSocketLike, state: Ingress, generation: number, nonce: string,
): Promise<void> {
  // Let the normal auth coordinator own cookie rotation and epoch fencing.
  // Only a same-endpoint Upgrade carries the new bearer, never a chat frame.
  try {
    const outcome = await ctx.deps.silentRefresh(state.sessionEpoch)
    if (!currentIngress(ctx, ws, state) || state.challenged !== generation ||
        generation <= state.attached || outcome.kind !== 'success' || outcome.epoch !== state.sessionEpoch) return
    const token = ctx.deps.getToken()
    if (!token) return
    const url = buildUserChatRenewUrl(state.url)
    const proof = instantiateHostSocket(ctx, url, ['bearer', 'r-' + nonce, token])
    if (!proof) return
    state.proof = proof
    proof.onopen = () => proof.close(1000)
    proof.onerror = () => { /* the original connection owns the bounded deadline */ }
    proof.onclose = () => { if (state.proof === proof) state.proof = null }
  } catch {
    // No retry, alternate URL or session admission here. The ingress deadline
    // falls back to ordinary socket recovery even if refresh never settles.
  }
}

function handleIngress(ctx: SocketCoreCtx, ws: WebSocketLike, raw: unknown): boolean {
  const msg = raw as { type?: string; version?: number; generation?: number; nonce?: unknown } | null
  if (msg?.type === 'sys.chat_offer') {
    if (msg.version === 1 && ctx.host?.runtimeEnv?.clientKind === 'web') {
      const url = resolveHostSocketUrl(ctx)
      if (url && isUserChatBridgeUrl(url)) offered.set(ctx, url)
    }
    return true
  }
  if (msg?.type !== 'sys.chat_reattach' && msg?.type !== 'sys.chat_renew') return false
  const state = negotiated.get(ws)
  const gen = msg.generation
  if (!state || !currentIngress(ctx, ws, state) || gen === undefined ||
      !Number.isSafeInteger(gen) || gen <= state.attached) return true
  if (msg.type === 'sys.chat_renew') {
    if (state.challenged > state.attached || typeof msg.nonce !== 'string' ||
        !/^[a-f0-9]{32}$/.test(msg.nonce)) return true
    state.challenged = gen
    void renewIngress(ctx, ws, state, gen, msg.nonce)
    return true
  }
  if (state.challenged > state.attached && state.challenged !== gen) return true
  state.attached = gen
  // Only re-announce current subscriptions. Do not run onopen, retry the
  // offline queue, fabricate an ACK, or replay a pending client message.
  if (!sendHelloFrameOnSocket(ctx, true, undefined, gen)) {
    ws.close(4509, 'server_restart')
    return true
  }
  if (ctx.snapshotWatchTimer) {
    clearTimeout(ctx.snapshotWatchTimer)
    ctx.snapshotWatchTimer = null
  }
  ctx.armSnapshotWatchdog()
  if (ctx.activeSessionId) ctx.reconcileSession(ctx.activeSessionId)
  return true
}

function instantiateHostSocket(
  ctx: SocketCoreCtx,
  url: string,
  protocols: string[],
): WebSocketLike | null {
  if (ctx.host?.openWebSocket) return ctx.host.openWebSocket(url, protocols)
  if (ctx.host?.runtimeEnv) return ctx.host.runtimeEnv.createWebSocket(url, protocols)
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
      // best-effort: socket may already be closed when backpressure check triggers close
      void err
    }
    return false
  }
  try {
    ws.send(data)
    return true
  } catch (err) {
    console.warn('[socketCore] ws.send failed; closing stalled socket:', err)
    try {
      ws.close(WS_CLOSE_CODE_STALLED, 'send failed')
    } catch (closeErr) {
      // best-effort: socket may already be closed/broken after ws.send failure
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
  runProbeWsAliveOnSocket(ctx, ws, timeoutMs, label)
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

function scheduleDeferredReconnectAfterAuthStale(ctx: SocketCoreCtx): void {
  if (!ctx.gateReady || !ctx.laneReady || !ctx.isBrowserOnline || ctx.deps.getAuthEpoch() < 0) {
    return
  }
  clearReconnectTimersInSocket(ctx)
  const { delay, nextAttempts } = nextReconnectDelay({ serverHintedDelay: 0 }, ctx.reconnectAttempts)
  ctx.reconnectAttempts = nextAttempts
  ctx.setStatus('会话续期中…', 'connecting')
  ctx.reconnectTimer = setTimeout(() => {
    ctx.reconnectTimer = null
    ctx.connect()
  }, delay)
  ctx.scheduleNotify()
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
    if (ctx.authEpoch !== socketEpoch) return
    if (ctx.deps.getAuthEpoch() !== sessionEpoch) {
      ctx.wsAuthRefreshInFlight = false
      if (ctx.gateReady && ctx.laneReady && ctx.isBrowserOnline && ctx.deps.getAuthEpoch() >= 0) {
        if (ctx.deps.getToken()) {
          ctx.connect()
          if (!hasReconnectChainPending(ctx) && resolveHostSocketUrl(ctx) !== null) {
            scheduleDeferredReconnectAfterAuthStale(ctx)
          }
        } else {
          scheduleDeferredReconnectAfterAuthStale(ctx)
        }
      }
      return
    }
    if (outcome.kind === 'success') {
      ctx.wsAuthRefreshInFlight = false
      if (ctx.deps.getToken()) {
        ctx.connect()
      } else {
        scheduleDeferredReconnectAfterAuthStale(ctx)
      }
      return
    }
    if (outcome.kind === 'invalid') {
      ctx.wsAuthRefreshInFlight = false
      tearDownAuthInSocket(ctx, outcome.epoch)
      return
    }
    if (outcome.kind === 'stale') {
      ctx.wsAuthRefreshInFlight = false
      scheduleDeferredReconnectAfterAuthStale(ctx)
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
  if (!ctx.deps.getToken()) {
    if (canAttemptMissingTokenAuthRecovery(ctx)) startWsAuthRecoveryInSocket(ctx)
    return
  }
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
    ctx.reconnectTimer = null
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
      // best-effort: goal state resync on socket open is advisory and retried on next reconnect
      void Promise.resolve(ctx.deps.syncGoalState?.(sessId)).catch(() => {})
    } catch {
      // best-effort: ignore synchronous throw from optional goal state resync hook
    }
  }
  try {
    ctx.host?.onStudioPush?.(null)
  } catch {
    // best-effort: studio push refresh on reconnect is advisory
  }
  try {
    ctx.host?.onAssistantInflightPush?.(null)
  } catch {
    // best-effort: assistant inflight refresh on reconnect is advisory
  }
}

function handleSocketOpen(ctx: SocketCoreCtx, ws: WebSocketLike): void {
  if (ctx.ws !== ws) return
  clearConnectHandshakeWatchdog(ctx, ws)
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
  } catch {
    // best-effort: hello frame send can fail if socket closes mid-open; close handler triggers reconnect
  }
  if (ctx.snapshotWatchTimer) {
    clearTimeout(ctx.snapshotWatchTimer)
    ctx.snapshotWatchTimer = null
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
    console.warn('[socketCore] dispatch frame failed:', err)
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
  if (!ctx.deps.getToken()) {
    if (canAttemptMissingTokenAuthRecovery(ctx)) startWsAuthRecoveryInSocket(ctx)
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
  ctx.reconnectTimer = setTimeout(() => {
    ctx.reconnectTimer = null
    ctx.connect()
  }, delay)
  ctx.scheduleNotify()
}

function handleSocketClose(
  ctx: SocketCoreCtx,
  ws: WebSocketLike,
  e: { code?: number; reason?: string },
): void {
  clearConnectHandshakeWatchdog(ctx, ws)
  forgetIngress(ws)
  if (ctx.pendingPing && ctx.pendingPing.ws === ws) {
    clearTimeout(ctx.pendingPing.timeoutId)
    ctx.pendingPing = null
  }
  if (ctx.ws !== ws) return
  if (ctx.keepAliveTimer) {
    clearInterval(ctx.keepAliveTimer)
    ctx.keepAliveTimer = null
  }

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
    if (ctx.deps.getToken() || canAttemptMissingTokenAuthRecovery(ctx)) {
      startWsAuthRecoveryInSocket(ctx)
    } else {
      tearDownAuthInSocket(ctx, ctx.deps.getAuthEpoch())
    }
    return
  }
  scheduleStandardReconnectOnClose(ctx, decision)
}

export function openSocketConnection(ctx: SocketCoreCtx): void {
  if (!ctx.gateReady || !ctx.laneReady || ctx.wsAuthRefreshInFlight) {
    return
  }
  if (ctx.ws && ctx.ws.readyState < 2) return
  if (!ctx.isBrowserOnline) {
    ctx.setStatus('离线', 'disconnected')
    return
  }
  const token = ctx.deps.getToken()
  if (!token) {
    if (canAttemptMissingTokenAuthRecovery(ctx)) startWsAuthRecoveryInSocket(ctx)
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
    const upgrade = offered.get(ctx) === url && ctx.host?.runtimeEnv?.clientKind === 'web'
    offered.delete(ctx)
    ws = instantiateHostSocket(ctx, upgrade ? buildIngressUpgradeUrl(url) : url,
      upgrade ? ['bearer', 'chat-renew-v1', token] : ['bearer', token])
    if (ws && upgrade) negotiated.set(ws, {
      url, authEpoch: ctx.authEpoch, sessionEpoch: ctx.deps.getAuthEpoch(),
      attached: 0, challenged: 0, proof: null,
    })
  } catch {
    ctx.setStatus('连接失败', 'disconnected')
    scheduleStandardReconnectOnClose(ctx, classifyClose(1006, 'connect_error'))
    return
  }
  if (!ws) {
    ctx.setStatus('未连接', 'disconnected')
    scheduleStandardReconnectOnClose(ctx, classifyClose(1006, 'connect_null'))
    return
  }
  clearReconnectTimersInSocket(ctx)
  if (ctx.pendingPing && ctx.pendingPing.ws !== ws) {
    clearTimeout(ctx.pendingPing.timeoutId)
    ctx.pendingPing = null
  }
  ctx.ws = ws
  ws.onopen = () => handleSocketOpen(ctx, ws)
  if (ctx.keepAliveTimer) clearInterval(ctx.keepAliveTimer)
  ctx.keepAliveTimer = setInterval(() => {
    probeWsAliveOnSocket(ctx, ws, PROBE_TIMEOUT_KEEPALIVE_MS, 'keepalive')
  }, KEEPALIVE_INTERVAL_MS)
  ws.onmessage = (ev) => handleSocketMessage(ctx, ws, ev)
  ws.onerror = () => {
    /* close event provides code & reason */
  }
  ws.onclose = (e) => handleSocketClose(ctx, ws, e)
  armConnectHandshakeWatchdog(ctx, ws, (timedOutWs) =>
    forceCloseTimedOutHandshake(ctx, timedOutWs, handleSocketClose),
  )
}

export function teardownSocketOnStop(ctx: SocketCoreCtx): void {
  clearConnectHandshakeWatchdog(ctx)
  offered.delete(ctx)
  forgetIngress(ctx.ws)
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
  } catch {
    // best-effort: ignore close error during client teardown when socket is already closed
  }
}

export function setGateReadyOnSocket(ctx: SocketCoreCtx, ready: boolean): void {
  const was = ctx.gateReady
  ctx.gateReady = ready
  if (ready && !was) ctx.connect()
  if (!ready && was) {
    clearConnectHandshakeWatchdog(ctx)
    offered.delete(ctx)
    forgetIngress(ctx.ws)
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
    } catch {
      // best-effort: ignore close error when gate closes an already-closed socket
    }
    ctx.setStatus('未连接', 'disconnected')
  }
}

const selfHealHooks: TransportSelfHealHooks = {
  resolveUrl: resolveHostSocketUrl,
  clearReconnectTimers: clearReconnectTimersInSocket,
  forgetIngress,
  startAuthRecovery: startWsAuthRecoveryInSocket,
  scheduleStandardReconnect: scheduleStandardReconnectOnClose,
}

export function retryConnectNowFlow(ctx: SocketCoreCtx, label = '重新连接中…'): boolean {
  return runRetryConnectNowFlow(ctx, label, selfHealHooks)
}

export function notifyNetworkOfflineFlow(ctx: SocketCoreCtx): void {
  runNotifyNetworkOfflineFlow(ctx, clearReconnectTimersInSocket)
}

export function notifyNetworkOnlineFlow(ctx: SocketCoreCtx): void {
  runNotifyNetworkOnlineFlow(ctx, selfHealHooks)
}

export function notifyTabVisibleFlow(ctx: SocketCoreCtx): void {
  runNotifyTabVisibleFlow(ctx, selfHealHooks)
}
