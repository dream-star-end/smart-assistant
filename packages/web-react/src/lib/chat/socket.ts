/**
 * v5 Web DOM adapter wrapper over zero-DOM `@openclaude/client-core/chat/socketCore/chatSocketCore`
 * (OCV5-1185 P1-3B).
 *
 * Bridges browser globals (`window`, `document`, `navigator`, `location`, `WebSocket`,
 * `requestAnimationFrame`) + Web app singletons (`appUpdate`, `incidentStore`, `emitStudioPush`,
 * `readSessionServiceTier`, `detectClientDeviceClass`, `apiErrorMessage`) into `ChatSocketCore`.
 */
import type {
  HttpRequestInitLike,
  RuntimeEnvAdapter,
  RuntimeLifecycleEvent,
  WebSocketLike,
} from '@openclaude/client-core/adapters'
import { ChatSocketCore } from '@openclaude/client-core/chat/socketCore/chatSocketCore'
import {
  type ChatSnapshot,
  type ChatSocketDeps as CoreChatSocketDeps,
  type ChatSocketHostAdapter,
  type DispatchStatus,
  type InterruptedContinuationTarget,
  LIVE_JOURNAL_MAX_MS,
  LIVE_JOURNAL_MAX_PAGES,
  LIVE_JOURNAL_OPEN_CURSOR,
  type OfflineItem,
  type QueuedSteerClaimHandle,
  RECOVERY_ADOPTION_GRACE_MS,
  RECOVERY_DECISION_GRACE_MS,
  TAPE_COMMIT_FINAL_GRACE_MS,
  UNPUBLISHED_TAPE_RETRY_DELAYS_MS,
  UNPUBLISHED_TAPE_RETRY_MAX_MS,
  WS_PATH,
} from '@openclaude/client-core/chat/socketCore/types'
import { getWebRuntimeEnv } from '../adapters/webRuntimeEnv'
import { apiErrorMessage } from '../api'
import { appUpdate } from '../appUpdate'
import { emitAssistantInflightPush } from '../assistantPush'
import { sessionDevice } from '../sessionExecution'
import { incidentStore } from '../incidentStore'
import { readSessionServiceTier } from '../sessionServiceTier'
import { emitStudioPush } from '../studio/push'
import { ensureFirstTextPaintVisibilityTracking } from './firstTextPaintVisibility'
import type { ChatStatusClass } from './pure'
import { type TransientNotice, recoverySkippedNotice } from './recoveryNotices'
import { detectClientDeviceClass } from './socket/outboundSendAndRetry'
import {
  automaticTurnRecoveryTarget,
  exactUserReplayPayload,
  interruptedContinuationIdentity,
  interruptedContinuationTarget,
  messageAttemptIdempotencyKey,
  nextStreamRenderCostMs,
  preciseRetryEligible,
  streamNotifyWindowMs,
} from './socket/pureHelpers'

export {
  automaticTurnRecoveryTarget,
  exactUserReplayPayload,
  interruptedContinuationIdentity,
  interruptedContinuationTarget,
  LIVE_JOURNAL_MAX_MS,
  LIVE_JOURNAL_MAX_PAGES,
  LIVE_JOURNAL_OPEN_CURSOR,
  messageAttemptIdempotencyKey,
  nextStreamRenderCostMs,
  preciseRetryEligible,
  RECOVERY_ADOPTION_GRACE_MS,
  RECOVERY_DECISION_GRACE_MS,
  recoverySkippedNotice,
  streamNotifyWindowMs,
  TAPE_COMMIT_FINAL_GRACE_MS,
  UNPUBLISHED_TAPE_RETRY_DELAYS_MS,
  UNPUBLISHED_TAPE_RETRY_MAX_MS,
}
export type {
  ChatSnapshot,
  ChatSocketDeps,
  ChatStatusClass,
  DispatchStatus,
  InterruptedContinuationTarget,
  OfflineItem,
  QueuedSteerClaimHandle,
  TransientNotice,
}

const LIFECYCLE_DOM_EVENTS: Record<RuntimeLifecycleEvent, string> = {
  focus: 'focus',
  pageshow: 'pageshow',
  'billing-paid': 'openclaude:billing-paid',
  'model-policy-fixed': 'openclaude:model-policy-fixed',
}

function createBrowserSocketRuntimeEnv(): RuntimeEnvAdapter {
  const base = getWebRuntimeEnv()
  return {
    clientKind: 'web',
    clientVersion: base.clientVersion,
    get clientBuildId() {
      return base.clientBuildId
    },
    isBackground: () =>
      typeof document !== 'undefined' && document.visibilityState !== 'visible',
    isOnline: () =>
      typeof navigator === 'undefined' || navigator.onLine !== false,
    createWebSocket: (url: string, protocols?: string[]) =>
      new WebSocket(url, protocols) as unknown as WebSocketLike,
    fetch: (input: string, init?: HttpRequestInitLike) => base.fetch(input, init),
    subscribeNetworkChange: (listener) => {
      if (typeof window === 'undefined') return () => {}
      const onOnline = () => listener(true)
      const onOffline = () => listener(false)
      window.addEventListener('online', onOnline)
      window.addEventListener('offline', onOffline)
      return () => {
        window.removeEventListener('online', onOnline)
        window.removeEventListener('offline', onOffline)
      }
    },
    subscribeBackgroundChange: (listener) => {
      if (typeof document === 'undefined') return () => {}
      const onVis = () => listener(document.visibilityState !== 'visible')
      document.addEventListener('visibilitychange', onVis)
      return () => {
        document.removeEventListener('visibilitychange', onVis)
      }
    },
    subscribeLifecycleEvent: (event, listener) => {
      if (typeof window === 'undefined') return () => {}
      const domEvent = LIFECYCLE_DOM_EVENTS[event]
      window.addEventListener(domEvent, listener)
      return () => {
        window.removeEventListener(domEvent, listener)
      }
    },
  }
}

// Do not release hello, pending controls or offline retries to a server that
// ignored the device parameter (e.g. during a rolling rollback).
function pinnedSocket(raw: WebSocketLike, id: string): WebSocketLike {
  let bound = false
  const socket: WebSocketLike = {
    get readyState() { return !bound && raw.readyState === 1 ? 0 : raw.readyState },
    get bufferedAmount() { return raw.bufferedAmount ?? 0 },
    send(data) {
      if (!bound) throw new Error('desktop not verified')
      raw.send(data)
    },
    close(code, reason) { raw.close(code, reason) },
    onopen: null, onmessage: null, onclose: null, onerror: null,
  }
  const timeout = setTimeout(() => raw.close(4000, 'desktop confirmation timeout'), 15000)
  raw.onmessage = e => {
    if (bound) return socket.onmessage?.(e)
    if (raw.readyState !== 1) return
    let ack
    try { ack = JSON.parse(String(e.data)) } catch { /* fail closed */ }
    if (ack?.type === 'sys.frontend_build') {
      socket.onmessage?.(e)
      return
    }
    if (ack?.type !== 'sys.desktop_bound' || ack.deviceId !== id) {
      raw.close(4000, 'desktop not verified')
      return
    }
    clearTimeout(timeout)
    bound = true
    socket.onopen?.(e)
  }
  raw.onclose = e => { clearTimeout(timeout); socket.onclose?.(e) }
  raw.onerror = e => socket.onerror?.(e)
  return socket
}

type Route = { user?: string; device: string | null; unregister?: () => void }

type ChatSocketDeps = CoreChatSocketDeps & {
  onStudioDelivery?: (owner: string, projectId: string, eventId: string) => void
}

function createWebChatSocketHostAdapter(route: Route, deps: ChatSocketDeps): ChatSocketHostAdapter {
  // Bind to the identity that actually opened this link, not the latest React render.
  let owner: { user?: string; epoch: number } | undefined
  const runtimeEnv = createBrowserSocketRuntimeEnv()
  return {
    runtimeEnv,
    resolveWsUrl: () => {
      if (typeof WebSocket === 'undefined') return null
      const proto =
        typeof location !== 'undefined' && location.protocol === 'https:' ? 'wss://' : 'ws://'
      const host = typeof location !== 'undefined' && location.host ? location.host : 'localhost'
      return `${proto}${host}${WS_PATH}${route.device ? '?device=' + encodeURIComponent(route.device) : ''}`
    },
    openWebSocket: (url, protocols) => {
      const raw = runtimeEnv.createWebSocket(url, protocols)
      owner = { user: route.user, epoch: deps.getAuthEpoch() }
      return route.device ? pinnedSocket(raw, route.device) : raw
    },
    isOnline: () => runtimeEnv.isOnline(),
    detectClientDeviceClass,
    readSessionServiceTier,
    formatSwitchAuthError: apiErrorMessage,
    onUserMessageAdded: ensureFirstTextPaintVisibilityTracking,
    onFrontendBuild: (build) => appUpdate.onServerBuild(build),
    onIncident: (frame) => incidentStore.ingest(frame),
    onStudioPush: (projectId, event) => {
      if (owner && (owner.user !== route.user || owner.epoch !== deps.getAuthEpoch())) return
      emitStudioPush(projectId)
      if (owner?.user && projectId && event?.type === 'compose.delivered') {
        deps.onStudioDelivery?.(owner.user, projectId, event.id)
      }
    },
    onAssistantInflightPush: (frame) => emitAssistantInflightPush(frame),
    registerBusyProbe: (probe) => { route.unregister = appUpdate.registerBusyProbe(probe) },
    scheduleFrame: (cb) =>
      typeof requestAnimationFrame === 'function' ? requestAnimationFrame(() => cb()) : null,
    cancelFrame: (handle) => {
      if (typeof cancelAnimationFrame === 'function') cancelAnimationFrame(handle)
    },
  }
}

export class ChatSocket extends ChatSocketCore {
  private readonly route: Route

  canChangeExecution(id: string) {
    return !this.isSessionBusy(id) && !this.controlQueue.some(item => item.sessId === id) &&
      !this.pendingRepoBind.has(id) && !this.automaticRecoveryPending.has(id) &&
      !this.serverSessionInflight.has(id) && !this.pendingRecoveryErrors.has(id) &&
      ![...this.claimedSteerDispatches.values()].some(item => item.sessId === id)
  }

  matchesExecution(id: string) {
    return this.route.device === sessionDevice(this.route.user, id)
  }

  // The bridge binds a whole transport at upgrade. Keep it pinned while a
  // turn is running; browsing another conversation must not interrupt it.
  selectExecution(user: string | undefined, device: string | null) {
    if (user === this.route.user && device === this.route.device) return true
    if (user && this.route.user === user && this.ws &&
        [...this.sessions.keys()].some(id => this.matchesExecution(id) && !this.canChangeExecution(id))) return false
    const reconnect = this.route.device !== device
    this.route.user = user
    this.route.device = device
    if (reconnect) this.reconnectForExecutionEnv()
    return true
  }

  // The core paces deltas across the whole link. A background turn can keep
  // that window open after a local send or the foreground final. Give these
  // two boundaries one paint opportunity, never a synchronous render inside
  // dispatch. A normal publication (including first text) wins the race.
  private requestForegroundPaint(id: string) {
    if (id !== this.activeSessionId) return
    const { version } = this.getSnapshot()
    const epoch = this.lifecycleEpoch
    this.host?.scheduleFrame?.(() => {
      if (epoch !== this.lifecycleEpoch || id !== this.activeSessionId ||
          this.getSnapshot().version !== version || !this.sessions.has(id)) return
      this.scheduleNotify({ immediate: true })
    })
  }

  override async sendMessage(input: Parameters<ChatSocketCore['sendMessage']>[0]) {
    const epoch = this.lifecycleEpoch
    const accepted = await super.sendMessage(input)
    if (accepted && epoch === this.lifecycleEpoch) this.requestForegroundPaint(input.sessId)
    return accepted
  }

  override dispatch(frame: Parameters<ChatSocketCore['dispatch']>[0]): void {
    // An old subscription can still deliver a late snapshot or cold-start
    // frame after the session moves. Never apply it to this link's first
    // unrelated chat. A busy owner keeps receiving its settlement even if
    // another tab has already changed the saved preference.
    const wire = frame as { peer?: { id?: unknown }; sessionId?: unknown }
    const id = wire.peer?.id ?? wire.sessionId
    if (this.route.user && typeof id === 'string' && !this.sessions.has(id) && !this.matchesExecution(id)) return
    const finishing = frame.type === 'outbound.message' && frame.isFinal &&
      typeof id === 'string' && id === this.activeSessionId ? this.sessions.get(id) : undefined
    const running = finishing?._sendingInFlight
    super.dispatch(frame)
    if (finishing && running && !finishing._sendingInFlight) this.requestForegroundPaint(finishing.id)
  }

  override safeWsSend(data: string): boolean {
    if (this.route.user) {
      const frame = JSON.parse(data)
      if (frame.type === 'inbound.hello') {
        frame.peers = frame.peers.filter((p: { peerId: string }) => this.matchesExecution(p.peerId))
        data = JSON.stringify(frame)
      } else {
        const sid = frame.peer?.id ?? frame.sessionId
        if (sid && !this.matchesExecution(sid)) return false
      }
    }
    return super.safeWsSend(data)
  }

  /** A routing change requires a new handshake even on a healthy transport.
   * Close through the normal recovery path; don't tear down session state. */
  reconnectForExecutionEnv(): void {
    const ws = this.ws
    if (ws && ws.readyState < 2) {
      this.relayReady = false
      this.reconnectAttempts = 0
      this.setStatus('正在切换执行环境…', 'connecting')
      ws.close(1000, 'execution environment changed')
    } else if (this.gateReady && this.laneReady && (!ws || ws.readyState === 3)) {
      this.retryConnectNow()
    }
  }

  disposeExecution() {
    this.stop()
    this.route.unregister?.()
    this.route.unregister = undefined
  }

  constructor(deps: ChatSocketDeps) {
    const route: Route = { device: null }
    super({ ...deps, host: createWebChatSocketHostAdapter(route, deps) })
    this.route = route
  }
}
