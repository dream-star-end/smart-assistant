/**
 * Tunnel client state machine (§4): connecting / registered / degraded / offline.
 *
 * Sleep / network-change hooks are methods (S6 wires Electron powerMonitor).
 * Token refresh drops the current WSS and reconnects with the new token,
 * skipping the attempt while HTTP streams are in-flight (R4).
 */

import {
  HEARTBEAT_INTERVAL_MS,
  HEARTBEAT_MIN_INTERVAL_MS,
  HEARTBEAT_TIMEOUT_MS,
  MUX_VERSION,
  REGISTER_TIMEOUT_MS,
} from './mux.mjs'
import { createBootstrap } from './bootstrap.mjs'
import { assertTunnelIdentity } from './identity.mjs'
import { RegisterError, mapClose, registerDesktopTunnel } from './register.mjs'
import { attachMuxHttpServer } from './muxHttpServer.mjs'

export const TunnelState = Object.freeze({
  OFFLINE: 'offline',
  CONNECTING: 'connecting',
  REGISTERED: 'registered',
  RECONNECTING: 'reconnecting',
  DEGRADED: 'degraded',
})

const TRANSIENT_RECONNECT_REASONS = new Set([
  'REPLACED',
  'WS_CLOSE',
  'ws_close',
  'replaced',
  'token_rotated',
  'desktop_tunnel_dropped',
  'suspend',
  'resume',
  'network_change',
])

// limit-registered: desktop.tunnel.max_connect_times_history
const MAX_CONNECT_TIMES_HISTORY = 200
// limit-registered: desktop.tunnel.token_drain_timeout_ms
const TOKEN_DRAIN_TIMEOUT_MS = 5_000

function jittered(base, jitter) {
  const span = base * jitter
  return Math.max(0, Math.round(base - span + Math.random() * 2 * span))
}

export function createTunnelClient(opts) {
  const {
    identity,
    registerOrigin,
    egressOrigin,
    spkiPin,
    deviceCaPem,
    containerId,
    localProofHash,
    keyringFp = '',
    handler,
    onOpenWs,
    onState,
    onUpdateRequired,
    onEvent,
    refreshToken,
    now = () => Date.now(),
    initialBackoffMs = 1_000,
    maxBackoffMs = 60_000,
    jitter = 0.2,
    heartbeatIntervalMs = HEARTBEAT_INTERVAL_MS,
    heartbeatTimeoutMs = HEARTBEAT_TIMEOUT_MS,
    minHeartbeatIntervalMs = HEARTBEAT_MIN_INTERVAL_MS,
    registerTimeoutMs = REGISTER_TIMEOUT_MS,
    killSwitchBackoffMs = 30_000,
    connectTimeoutMs = 15_000,
  } = opts

  assertTunnelIdentity(identity)
  const beatGap = Math.max(minHeartbeatIntervalMs, 1)

  const bootstrap = createBootstrap({ registerOrigin, egressOrigin, spkiPin, deviceCaPem })
  let state = TunnelState.OFFLINE
  let stopped = true
  let suspended = false
  let updateRequired = false
  let ws = null
  let mux = null
  let backoffMs = initialBackoffMs
  let reconnectTimer = null
  let heartbeatTimer = null
  let lastHeartbeatAck = 0
  let lastHeartbeatSent = 0
  let missedAcks = 0
  let generation = typeof identity.getGeneration === 'function' ? identity.getGeneration() : 0
  let inFlightRefresh = null
  let connectEpoch = 0
  let activeConnectEpoch = 0
  const connectTimes = []

  const emit = (event, extra = {}) => {
    onEvent?.(event, { state, ...extra })
  }

  const setState = (next) => {
    if (state === next) return
    state = next
    onState?.(next)
    emit('state', { state: next })
  }

  const clearTimers = () => {
    if (reconnectTimer) {
      clearTimeout(reconnectTimer)
      reconnectTimer = null
    }
    if (heartbeatTimer) {
      clearInterval(heartbeatTimer)
      heartbeatTimer = null
    }
  }

  const dropSocket = (code, reason) => {
    const currentMux = mux
    const currentWs = ws
    mux = null
    ws = null
    lastHeartbeatAck = 0
    lastHeartbeatSent = 0
    missedAcks = 0
    if (heartbeatTimer) {
      clearInterval(heartbeatTimer)
      heartbeatTimer = null
    }
    try { currentMux?.close() } catch { /* */ }
    try { currentWs?.close(code, reason) } catch { /* */ }
  }

  const scheduleReconnect = (reason, { minDelay, state: nextState } = {}) => {
    if (stopped || updateRequired || suspended) return
    const resolvedState = nextState || (TRANSIENT_RECONNECT_REASONS.has(reason)
      ? TunnelState.RECONNECTING
      : TunnelState.DEGRADED)
    setState(resolvedState)
    if (reconnectTimer) return
    const base = Math.max(minDelay ?? 0, backoffMs)
    const delay = jittered(base, jitter)
    emit('backoff', { reason, delay, backoffMs })
    reconnectTimer = setTimeout(() => {
      reconnectTimer = null
      backoffMs = Math.min(maxBackoffMs, Math.max(initialBackoffMs, backoffMs * 2))
      void connect('backoff')
    }, delay)
    reconnectTimer.unref?.()
  }

  const stopReconnectForever = (reason) => {
    updateRequired = reason === 'update_required' || reason === 'mux_version'
    stopped = true
    suspended = false
    connectEpoch += 1
    activeConnectEpoch = 0
    clearTimers()
    dropSocket(1008, reason)
    setState(TunnelState.OFFLINE)
    if (updateRequired) onUpdateRequired?.({ reason })
    emit('stopped', { reason })
  }

  const startHeartbeat = () => {
    lastHeartbeatAck = now()
    lastHeartbeatSent = 0
    missedAcks = 0
    const beat = () => {
      if (!ws || !mux) return
      const t = now()
      if (lastHeartbeatSent && t - lastHeartbeatSent < beatGap) return
      if (t - lastHeartbeatAck > heartbeatTimeoutMs) {
        missedAcks += 1
        emit('heartbeat_timeout', { missedAcks })
        if (missedAcks >= 1) {
          try { mux.goaway('heartbeat_timeout') } catch { /* */ }
          dropSocket(4001, 'heartbeat_timeout')
          scheduleReconnect('heartbeat_timeout')
        }
        return
      }
      lastHeartbeatSent = t
      try { mux.sendHeartbeat(t) } catch { /* */ }
    }
    beat()
    heartbeatTimer = setInterval(beat, heartbeatIntervalMs)
    heartbeatTimer.unref?.()
  }

  async function connect(reason = 'start') {
    if (stopped || updateRequired || suspended) return
    if (state === TunnelState.CONNECTING && activeConnectEpoch === connectEpoch && activeConnectEpoch > 0) return
    const myEpoch = ++connectEpoch
    activeConnectEpoch = myEpoch
    dropSocket(4001, 'reconnect')
    setState(TunnelState.CONNECTING)
    if (connectTimes.length >= MAX_CONNECT_TIMES_HISTORY) connectTimes.shift()
    connectTimes.push(now())
    emit('connecting', { reason, generation })
    const tls = bootstrap.tlsOptionsFor(identity)
    try {
      const { ws: sock, ack } = await registerDesktopTunnel({
        registerUrl: bootstrap.registerUrl,
        tls,
        identity,
        containerId,
        localProofHash,
        keyringFp,
        muxVersion: MUX_VERSION,
        timeoutMs: registerTimeoutMs,
        connectTimeoutMs,
      })
      if (activeConnectEpoch === myEpoch) activeConnectEpoch = 0
      // Re-check lifecycle state immediately after async handshake so stop(),
      // onSuspend(), or a newer onNetworkChange() can never be resurrected.
      if (stopped || updateRequired || suspended || myEpoch !== connectEpoch) {
        const abortReason = stopped ? 'stopped' : suspended ? 'suspend' : 'superseded'
        try { sock.close(1000, abortReason) } catch { /* ignore: socket already closed during abort */ }
        return
      }
      ws = sock
      mux = attachMuxHttpServer({
        transport: {
          send(data) {
            sock.sendBinary(data)
          },
          close(code, why) {
            sock.close(code, why)
          },
          terminate() {
            sock.terminate()
          },
          on(event, cb) {
            sock.on(event, cb)
          },
          off(event, cb) {
            sock.off(event, cb)
          },
        },
        handler,
        onOpenWs,
        onHeartbeatAck() {
          lastHeartbeatAck = now()
          missedAcks = 0
        },
        onFailClosed(err) {
          if (ws !== sock || myEpoch !== connectEpoch) return
          emit('fail_closed', { message: err.message, code: err.code })
          dropSocket(4001, err.message)
          if (!stopped && !updateRequired && !suspended) scheduleReconnect('fail_closed')
        },
      })
      sock.on('error', (err) => {
        emit('ws_error', { message: err?.code || err?.message })
      })
      sock.on('close', (code, reasonBuf) => {
        if (ws !== sock || myEpoch !== connectEpoch) return
        const why = Buffer.isBuffer(reasonBuf) ? reasonBuf.toString('utf8') : String(reasonBuf ?? '')
        const mapped = mapClose(code, why)
        emit('ws_close', { code, reason: why, mapped: mapped.code })
        dropSocket(code, why)
        if (stopped || updateRequired || suspended) return
        if (mapped.code === 'UPDATE_REQUIRED' || mapped.code === 'MUX_VERSION') {
          stopReconnectForever(mapped.code === 'MUX_VERSION' ? 'mux_version' : 'update_required')
          return
        }
        if (mapped.code === 'STALE_GENERATION') {
          void rotateAndReconnect('stale_generation')
          return
        }
        scheduleReconnect(mapped.code || 'ws_close')
      })
      backoffMs = initialBackoffMs
      generation = ack.generation ?? (typeof identity.getGeneration === 'function' ? identity.getGeneration() : generation)
      setState(TunnelState.REGISTERED)
      startHeartbeat()
      emit('register_ok', { ack })
    } catch (err) {
      if (activeConnectEpoch === myEpoch) activeConnectEpoch = 0
      emit('connect_error', { code: err?.code, message: err?.message, status: err?.status })
      if (myEpoch !== connectEpoch) return
      dropSocket(4001, err?.message)
      if (stopped || updateRequired || suspended) return
      if (err instanceof RegisterError && (err.code === 'UPDATE_REQUIRED' || err.code === 'MUX_VERSION')) {
        stopReconnectForever(err.code === 'MUX_VERSION' ? 'mux_version' : 'update_required')
        return
      }
      if (err instanceof RegisterError && err.code === 'SERVER_UNSUPPORTED_SCOPE') {
        stopReconnectForever('unsupported_scope')
        return
      }
      if (err instanceof RegisterError && err.code === 'FLAG_OFF') {
        stopReconnectForever('flag_off')
        return
      }
      if (err instanceof RegisterError && err.code === 'KILLSWITCH') {
        setState(TunnelState.DEGRADED)
        scheduleReconnect('killswitch', { minDelay: killSwitchBackoffMs, state: TunnelState.DEGRADED })
        return
      }
      if (err instanceof RegisterError && (err.code === 'STALE_GENERATION' || err.code === 'UNAUTHORIZED')) {
        if (typeof refreshToken === 'function') {
          void rotateAndReconnect(err.code)
          return
        }
        stopReconnectForever(err.code === 'STALE_GENERATION' ? 'stale_generation' : 'unauthorized')
        return
      }
      scheduleReconnect(err?.code || 'connect_error')
    }
  }

  async function drainInFlightStreams() {
    const waitStart = now()
    while (mux && mux.size > 0 && !stopped && !updateRequired && !suspended && now() - waitStart < TOKEN_DRAIN_TIMEOUT_MS) {
      await new Promise((r) => setTimeout(r, 50))
    }
  }

  async function rotateAndReconnect(reason, { skipRefresh = false } = {}) {
    if (stopped || updateRequired || suspended) return
    if (inFlightRefresh) return inFlightRefresh
    const startEpoch = connectEpoch
    inFlightRefresh = (async () => {
      emit('token_refresh', { reason, inFlight: mux?.size ?? 0, skipRefresh })
      await drainInFlightStreams()
      if (stopped || updateRequired || suspended || startEpoch !== connectEpoch) return
      dropSocket(4001, 'token_rotated')
      if (!skipRefresh && typeof refreshToken === 'function') {
        try {
          const next = await refreshToken({ reason, generation })
          if (next?.token) identity.setSession?.(next.token, next.generation)
          if (typeof next?.generation === 'number') generation = next.generation
        } catch (err) {
          emit('token_refresh_failed', { message: err.message })
          if (!stopped && !updateRequired && !suspended) scheduleReconnect('token_refresh_failed')
          return
        }
      } else if (typeof identity.getGeneration === 'function') {
        generation = identity.getGeneration()
      }
      if (stopped || updateRequired || suspended || startEpoch !== connectEpoch) return
      backoffMs = initialBackoffMs
      await connect('token_refresh')
    })().finally(() => {
      inFlightRefresh = null
    })
    return inFlightRefresh
  }

  return {
    get state() {
      return state
    },
    get generation() {
      return generation
    },
    get bootstrap() {
      return bootstrap
    },
    get muxSize() {
      return mux?.size ?? 0
    },
    get connectTimes() {
      return connectTimes.slice()
    },
    get updateRequired() {
      return updateRequired
    },
    get stopped() {
      return stopped
    },
    get isRefreshing() {
      return inFlightRefresh !== null
    },
    syncGeneration(nextGeneration) {
      if (typeof nextGeneration === 'number' && nextGeneration > generation) {
        generation = nextGeneration
      }
    },
    start() {
      stopped = false
      suspended = false
      updateRequired = false
      connectEpoch += 1
      activeConnectEpoch = 0
      clearTimers()
      backoffMs = initialBackoffMs
      void connect('start')
    },
    stop(reason = 'stop') {
      stopped = true
      suspended = false
      connectEpoch += 1
      activeConnectEpoch = 0
      clearTimers()
      dropSocket(1000, reason)
      setState(TunnelState.OFFLINE)
    },
    onSuspend() {
      emit('suspend', {})
      suspended = true
      connectEpoch += 1
      activeConnectEpoch = 0
      clearTimers()
      try { mux?.goaway('suspend') } catch { /* ignore: mux already closed on suspend */ }
      dropSocket(4001, 'suspend')
      if (!stopped && !updateRequired) setState(TunnelState.RECONNECTING)
    },
    onResume() {
      emit('resume', {})
      suspended = false
      if (stopped || updateRequired) return
      connectEpoch += 1
      activeConnectEpoch = 0
      clearTimers()
      backoffMs = initialBackoffMs
      void connect('resume')
    },
    onNetworkChange() {
      emit('network_change', {})
      connectEpoch += 1
      activeConnectEpoch = 0
      clearTimers()
      try { mux?.goaway('network_change') } catch { /* ignore: mux already closed on network change */ }
      dropSocket(4001, 'network_change')
      if (stopped || updateRequired || suspended) return
      setState(TunnelState.RECONNECTING)
      backoffMs = initialBackoffMs
      void connect('network_change')
    },
    refreshAndReconnect(reason = 'manual_refresh') {
      return rotateAndReconnect(reason, { skipRefresh: false })
    },
    reconnectWithCurrentToken(reason = 'token_rotated') {
      return rotateAndReconnect(reason, { skipRefresh: true })
    },
    send(frame) {
      if (!ws) throw new Error('not registered')
      ws.sendBinary(frame)
    },
    sendHeartbeat() {
      mux?.sendHeartbeat(now())
    },
  }
}

