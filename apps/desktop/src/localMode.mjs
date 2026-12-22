/**
 * Kill switch 503 and Host loss suspend the local process until cooldown.
 * This controller never changes the chat destination or resends a message.
 */

export const LocalMode = Object.freeze({
  CLOUD: 'cloud',
  LOCAL: 'local',
  FALLBACK: 'fallback',
})

export const DEFAULT_KILL_SWITCH_COOLDOWN_MS = 30_000

export function localModeTrayLabel(mode, { desired } = {}) {
  if (mode === LocalMode.LOCAL) return '我的电脑：已就绪'
  if (mode === LocalMode.FALLBACK) return '我的电脑：连接异常'
  if (desired === true) return '我的电脑：正在连接'
  return '我的电脑：未开启'
}

export function createLocalModeController({
  now = () => Date.now(),
  cooldownMs = DEFAULT_KILL_SWITCH_COOLDOWN_MS,
  onChange = () => {},
  audit = () => {},
} = {}) {
  let desired = false
  let mode = LocalMode.CLOUD
  let lastBlockAt = 0
  let lastBlockReason = null
  let enableAttempts = 0

  function emit(reason) {
    try {
      audit({ event: 'local_mode', mode, desired, reason, lastBlockReason })
    } catch {
      /* */
    }
    onChange({ mode, desired, reason, lastBlockReason, lastBlockAt })
  }

  function inCooldown(at = now()) {
    return lastBlockAt > 0 && at - lastBlockAt < cooldownMs
  }

  function enterFallback(reason, at = now()) {
    lastBlockAt = at
    lastBlockReason = reason
    desired = false
    if (mode === LocalMode.FALLBACK) {
      emit(reason)
      return { ok: true, mode, blocked: true, reason }
    }
    mode = LocalMode.FALLBACK
    emit(reason)
    return { ok: true, mode, blocked: true, reason }
  }

  return {
    get mode() {
      return mode
    },
    get desired() {
      return desired
    },
    get lastBlockReason() {
      return lastBlockReason
    },
    get lastBlockAt() {
      return lastBlockAt
    },
    get enableAttempts() {
      return enableAttempts
    },
    inCooldown,
    status() {
      return {
        mode,
        desired,
        lastBlockReason,
        lastBlockAt,
        cooldownRemainingMs: inCooldown() ? Math.max(0, cooldownMs - (now() - lastBlockAt)) : 0,
        label: localModeTrayLabel(mode, { desired }),
      }
    },
    enableLocal({ force = false } = {}) {
      enableAttempts += 1
      if (!force && inCooldown()) {
        emit('cooldown')
        return { ok: false, mode, reason: 'cooldown', retryAfterMs: Math.max(0, cooldownMs - (now() - lastBlockAt)) }
      }
      desired = true
      mode = LocalMode.LOCAL
      emit('enable')
      return { ok: true, mode }
    },
    disableLocal(reason = 'user') {
      desired = false
      mode = LocalMode.CLOUD
      emit(reason)
      return { ok: true, mode }
    },
    fallbackCloud(reason = 'user') {
      desired = false
      mode = LocalMode.CLOUD
      emit(reason === 'user' ? 'fallback-cloud' : reason)
      return { ok: true, mode }
    },
    noteKillSwitch() {
      return enterFallback('killswitch')
    },
    noteHostUnavailable(reason = 'host_unavailable') {
      return enterFallback(reason)
    },
    noteTunnelOffline() {
      if (mode !== LocalMode.LOCAL && mode !== LocalMode.FALLBACK) return { ok: true, mode }
      return enterFallback('tunnel_offline')
    },
    noteFlagOff() {
      return enterFallback('flag_off')
    },
  }
}

/** A user request is single-use. Startup and automatic reconnect must never
 * undo a later cloud selection, even if the two ready events arrive twice. */
export function createLocalRouteIntent() {
  let pending = false
  return {
    request() { pending = true },
    cancel() { pending = false },
    takeIfReady(tunnel, gateway) {
      if (!pending || tunnel !== 'registered' || !gateway?.running || gateway.degraded || gateway.error) return false
      pending = false
      return true
    },
  }
}
