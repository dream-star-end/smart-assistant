// Private, per-utilityProcess transport. A product page cannot reach this port.
// A permission answer unlocks only the original immutable preparation.
const request = 'clarvy:computer'
const response = 'clarvy:computer-result'
const rejected = message => ({ ok: false, message })
const invalid = rejected('操作已过期或已停止，请重新说明需要做什么')
const unavailable = rejected('本机未连接或已锁屏，没有继续操作')
const key = ({ sessionId, turnKey }) => JSON.stringify([sessionId, turnKey])
const valid = value => typeof value === 'string' && value.length > 0 && value.length <= 1024
const matches = (a, b) => a.id === b.id && a.sessionId === b.sessionId &&
  a.turnKey === b.turnKey && a.toolUseId === b.toolUseId

export function attachComputerChannel({
  child, controller, enabled, activity = () => {}, expiresMs = 180_000,
}) {
  let disposed = false
  let active = null
  let last = null
  const stopped = new Set()
  const seen = new Set()
  function remember(set, value, limit) {
    set.add(value)
    if (set.size > limit) set.delete(set.values().next().value)
  }

  function send(msg, result) {
    if (disposed) return
    try {
      child.postMessage({ ...result, type: response, id: msg.id, phase: msg.phase })
    } catch { stop() }
  }
  function discard(entry, cancel = false) {
    if (!entry || entry !== active) return
    clearTimeout(entry.timer)
    active = null
    if (cancel) {
      entry.abort.abort()
      controller.cancel(entry.request.id)
    }
  }
  function stop() {
    if (disposed) return
    if (last) remember(stopped, key(last), 128)
    const entry = active
    discard(entry, true)
    controller.stop()
    last = null
    activity(false)
    if (entry?.pending) send(entry.pending, invalid)
  }
  function cancel(msg) {
    const entry = active
    if (entry && matches(entry.request, msg)) {
      discard(entry, true)
      if (entry.pending) send(entry.pending, invalid)
    }
  }
  async function receive(msg) {
    if (disposed || msg?.type !== request ||
      ![msg.id, msg.sessionId, msg.turnKey, msg.toolUseId].every(valid)) return
    if (msg.phase === 'cancel') return cancel(msg)
    if (msg.phase !== 'prepare' && msg.phase !== 'execute') return
    if (!enabled()) {
      stop()
      return send(msg, unavailable)
    }
    if (stopped.has(key(msg))) return send(msg, invalid)
    const preparing = msg.phase === 'prepare'
    if (preparing) {
      if (seen.has(msg.id)) return send(msg, invalid)
      if (active) return send(msg, rejected('本机有一项操作正等待完成，请先处理当前操作'))
      remember(seen, msg.id, 512)
      const { id, sessionId, turnKey, toolUseId } = msg
      const identity = { id, sessionId, turnKey, toolUseId }
      const timer = setTimeout(() => cancel(identity), expiresMs)
      timer.unref?.()
      active = { request: identity, abort: new AbortController(), timer, pending: msg }
      last = identity
    } else {
      if (!active || active.pending || !matches(active.request, msg) || Object.hasOwn(msg, 'args')) {
        return send(msg, invalid)
      }
      active.pending = msg
    }
    const entry = active
    try {
      activity(true)
      const reply = preparing
        ? await controller.prepare(msg, entry.abort.signal)
        : await controller.execute(msg, entry.abort.signal)
      if (disposed || active !== entry) return
      if (!enabled()) return stop()
      if (!reply || typeof reply.ok !== 'boolean') throw new Error('COMPUTER_RESULT')
      entry.pending = null
      if (!preparing || !reply.ok) discard(entry)
      send(msg, reply)
    } catch {
      if (active !== entry) return
      discard(entry, true)
      send(msg, rejected('桌面操作未获确认，请检查目标窗口。不要重复执行。'))
    }
  }
  const onMessage = msg => { void receive(msg).catch(() => stop()) }
  function dispose() {
    if (disposed) return
    stop()
    disposed = true
    child.removeListener('message', onMessage)
    controller.dispose()
  }
  child.on('message', onMessage)
  return { stop, dispose }
}
