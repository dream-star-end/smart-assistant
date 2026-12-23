import { DESKTOP_ROUTE_CONTRACT_VERSION } from './host/desktopRouteContract.mjs'

export function routingRequest(mode, deviceId) {
  return { mode, device_id: deviceId, ...(mode === 'desktop' ? { route_contract: DESKTOP_ROUTE_CONTRACT_VERSION } : {}) }
}

export function confirmsRoute(reply, mode, deviceId) {
  if (reply?.ok !== true || reply.mode !== mode || !deviceId ||
      reply.has_device !== true || reply.device_id !== deviceId) return false
  // Servers before negotiation spoke the original v1 contract only.
  const version = reply.route_contract === undefined ? 1 : reply.route_contract
  return mode === 'cloud' || (mode === 'desktop' && version === DESKTOP_ROUTE_CONTRACT_VERSION)
}

/**
 * One instance per signed-in desktop Host lifetime. Gateway process existence,
 * a tunnel registration and a server route acknowledgement are independent.
 * A reconnect reuses an acknowledgement, never a message or an old Host.
 */
export function hasExecutionChannel(tunnel, gateway) {
  return tunnel === 'registered' && gateway?.running === true &&
    gateway.executionReady === true && !gateway.degraded && !gateway.error
}

export function createLocalExecution({ current, activate, onChange }) {
  let stage = null
  let channel = false
  let route = 'idle'
  let fault = null
  let cancelled = false

  const live = () => !cancelled && current()
  function publish(next) {
    if (stage === next) return
    stage = next
    onChange(next)
  }

  function reconcile() {
    if (!live()) return
    if (fault || route === 'rejected') return publish('failed')
    if (!channel) return publish('starting')
    if (route === 'confirmed') return publish('ready')
    if (route === 'sending') return
    route = 'sending'
    publish('routing')
    // Serialization belongs to the caller. Recheck the actual generation
    // inside its queue as a profile or a cloud selection can overtake us.
    const canSend = () => live() && channel && !fault
    const settle = accepted => {
      if (!live()) return
      // null signals that no request went out (e.g. lost the tunnel in queue).
      route = accepted === null ? 'idle' : accepted === true ? 'confirmed' : 'rejected'
      reconcile()
    }
    void Promise.resolve().then(() => canSend() ? activate(canSend) : null)
      .then(settle, () => settle(false))
  }

  return {
    get stage() { return stage },
    update(tunnel, gateway, hostError) {
      if (!live()) return
      channel = hasExecutionChannel(tunnel, gateway)
      fault = hostError || gateway?.degraded || gateway?.error || null
      reconcile()
    },
    cancel() { cancelled = true },
  }
}
