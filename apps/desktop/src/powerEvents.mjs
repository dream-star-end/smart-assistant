/**
 * Sleep / wake / network-change bridge (design §4.2, E11).
 * Electron `powerMonitor` emits suspend/resume, while Electron `net` is NOT an
 * EventEmitter (it exposes `net.isOnline()` / `net.online`). We bridge both:
 *   1. EventEmitter listeners when `net.on` is present (tests / custom sources),
 *   2. Lightweight local `net.isOnline()` + `os.networkInterfaces()` fingerprint
 *      polling so offline/online transitions and WiFi/VPN/Ethernet swaps trigger
 *      immediate reconnects instead of waiting 45s for heartbeat timeout, and
 *   3. `notifyNetworkStatus(online)` for renderer `online`/`offline` IPC forwarding.
 */
import os from 'node:os'

export const POWER_EVENTS = Object.freeze(['suspend', 'resume', 'offline', 'online', 'network_change'])
// limit-registered: desktop.power.net_poll_interval_ms
export const DEFAULT_NET_POLL_INTERVAL_MS = 5_000

export function normalizePowerEvent(event) {
  if (event === 'suspend' || event === 'resume') return event
  if (event === 'offline' || event === 'online' || event === 'network_change') return 'network_change'
  return null
}

function readOnlineState(net) {
  if (!net || typeof net !== 'object') return null
  try {
    if (typeof net.isOnline === 'function') return Boolean(net.isOnline())
    if (typeof net.online === 'boolean') return net.online
  } catch {
    /* ignore: net availability probe failed */
  }
  return null
}

export function networkInterfaceFingerprint(getInterfaces = os.networkInterfaces) {
  if (typeof getInterfaces !== 'function') return null
  try {
    const map = getInterfaces()
    if (!map || typeof map !== 'object') return null
    const entries = []
    for (const [name, list] of Object.entries(map)) {
      if (!Array.isArray(list)) continue
      for (const info of list) {
        if (!info || info.internal) continue
        if (typeof info.address !== 'string' || !info.address) continue
        entries.push(`${name}:${info.family ?? ''}:${info.address}`)
      }
    }
    entries.sort()
    return entries.join('|')
  } catch {
    /* ignore: os.networkInterfaces unavailable in restricted sandbox */
    return null
  }
}

export function createPowerEventBridge({
  onSuspend,
  onResume,
  onNetworkChange,
  pollIntervalMs = DEFAULT_NET_POLL_INTERVAL_MS,
  networkInterfaces = os.networkInterfaces,
} = {}) {
  const attached = []
  let netPollTimer = null
  let trackedNet = null
  let pollIntervalEffective = Math.max(50, Number(pollIntervalMs) || DEFAULT_NET_POLL_INTERVAL_MS)
  let pollingActive = false
  let suspended = false
  let hasBaseline = false
  let lastOnline = null
  let lastFingerprint = null

  function handle(event) {
    const normalized = normalizePowerEvent(event)
    if (normalized === 'suspend') {
      suspended = true
      clearPollTimerOnly()
      onSuspend?.()
    } else if (normalized === 'resume') {
      suspended = false
      if (pollingActive && trackedNet !== null) startPollTimer()
      onResume?.()
    } else if (normalized === 'network_change') {
      onNetworkChange?.()
    }
    return normalized
  }

  function listen(emitter, event, mapped) {
    if (!emitter || typeof emitter.on !== 'function') return
    const handler = () => handle(mapped || event)
    emitter.on(event, handler)
    attached.push({ emitter, event, handler })
  }

  function clearPollTimerOnly() {
    if (netPollTimer) {
      clearInterval(netPollTimer)
      netPollTimer = null
    }
  }

  function startPollTimer() {
    if (netPollTimer || !pollingActive || suspended) return
    checkNetworkNow(trackedNet)
    netPollTimer = setInterval(() => {
      checkNetworkNow()
    }, pollIntervalEffective)
    netPollTimer.unref?.()
  }

  function stopNetPoll() {
    clearPollTimerOnly()
    pollingActive = false
    hasBaseline = false
    lastOnline = null
    lastFingerprint = null
  }

  function checkNetworkNow(netOverride) {
    const netRef = netOverride !== undefined ? netOverride : trackedNet
    const nextOnline = readOnlineState(netRef)
    const nextFp = networkInterfaceFingerprint(networkInterfaces)
    if (!hasBaseline) {
      hasBaseline = true
      lastOnline = nextOnline
      lastFingerprint = nextFp
      return null
    }
    const prevOnline = lastOnline
    const prevFp = lastFingerprint
    lastOnline = nextOnline
    lastFingerprint = nextFp

    if (prevOnline !== null && nextOnline !== null && nextOnline !== prevOnline) {
      return handle(nextOnline ? 'online' : 'offline')
    }
    if (nextOnline !== false && prevFp !== null && nextFp !== null && nextFp !== prevFp) {
      return handle('network_change')
    }
    return null
  }

  return {
    handle,
    checkNetworkNow,
    get isPolling() {
      return netPollTimer !== null
    },
    setPollingActive(active) {
      const next = active === true
      if (next === pollingActive) return
      if (!next) {
        stopNetPoll()
        return
      }
      pollingActive = true
      if (!suspended) startPollTimer()
    },
    notifyNetworkStatus(isOnline) {
      const next = Boolean(isOnline)
      if (hasBaseline && lastOnline === next) return null
      hasBaseline = true
      lastOnline = next
      return handle(next ? 'online' : 'offline')
    },
    attachElectron({ powerMonitor, net, pollIntervalMs: overridePollMs, startPolling = true } = {}) {
      listen(powerMonitor, 'suspend', 'suspend')
      listen(powerMonitor, 'resume', 'resume')
      if (net && typeof net.on === 'function') {
        listen(net, 'online', 'online')
        listen(net, 'offline', 'offline')
        return
      }
      stopNetPoll()
      trackedNet = net ?? null
      pollIntervalEffective = Math.max(
        50,
        Number(overridePollMs ?? pollIntervalMs) || DEFAULT_NET_POLL_INTERVAL_MS,
      )
      if (startPolling) {
        pollingActive = true
        if (!suspended) startPollTimer()
      }
    },
    attachSource(source) {
      if (!source || typeof source.on !== 'function') return
      for (const event of POWER_EVENTS) listen(source, event, event)
    },
    detach() {
      stopNetPoll()
      trackedNet = null
      for (const item of attached) {
        try {
          item.emitter.off?.(item.event, item.handler)
          item.emitter.removeListener?.(item.event, item.handler)
        } catch {
          /* ignore: listener already removed during detach */
        }
      }
      attached.length = 0
    },
  }
}
