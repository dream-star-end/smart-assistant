// A single Mac helper per Pilot session. OS input is framed JSON on a private
// pipe; never put commands, window names or dictated text in source or argv.
import { spawn } from 'node:child_process'
import { createInterface } from 'node:readline'
import { macProgram } from './mac-native.mjs'
import { createWindowDiscovery } from './window-discovery.mjs'

const virtualKeys = {
  a: 0, s: 1, d: 2, f: 3, h: 4, g: 5, z: 6, x: 7, c: 8, v: 9, b: 11, q: 12,
  w: 13, e: 14, r: 15, y: 16, t: 17, 1: 18, 2: 19, 3: 20, 4: 21, 6: 22, 5: 23,
  '=': 24, 9: 25, 7: 26, '-': 27, 8: 28, 0: 29, ']': 30, o: 31, u: 32, '[': 33,
  i: 34, p: 35, enter: 36, return: 36, l: 37, j: 38, "'": 39, k: 40, ';': 41,
  '\\': 42, ',': 43, '/': 44, n: 45, m: 46, '.': 47, tab: 48, space: 49, '`': 50,
  backspace: 51, escape: 53, esc: 53, f5: 96, f6: 97, f7: 98, f3: 99, f8: 100,
  f9: 101, f11: 103, f10: 109, f12: 111, home: 115, pageup: 116, delete: 117,
  f4: 118, end: 119, f2: 120, pagedown: 121, f1: 122, left: 123, right: 124, down: 125, up: 126,
}
const modifiers = {
  shift: 1 << 17, ctrl: 1 << 18, control: 1 << 18, alt: 1 << 19, option: 1 << 19,
  primary: 1 << 20, cmd: 1 << 20, command: 1 << 20, meta: 1 << 20,
}

function encodeAction(action) {
  const request = { type: action.type, windowId: action.windowId }
  const point = (x, y) => {
    if (![x, y].every(n => Number.isFinite(n) && Math.abs(n) < 1_000_000)) throw new Error('PILOT_INVALID_POINT')
    return [Math.round(x), Math.round(y)]
  }
  switch (action.type) {
    case 'focus':
      return { ...request, id: action.id }
    case 'key': {
      if (typeof action.key !== 'string' || action.key.length > 48) throw new Error('PILOT_INVALID_KEY')
      const parts = action.key.toLowerCase().split('+').map(part => part.trim())
      const code = virtualKeys[parts.pop()]
      let flags = 0
      if (!Number.isInteger(code)) throw new Error('PILOT_INVALID_KEY')
      for (const part of parts) {
        const flag = modifiers[part]
        if (!Number.isInteger(flag) || (flags & flag)) throw new Error('PILOT_INVALID_KEY')
        flags |= flag
      }
      return { ...request, code, flags }
    }
    case 'type':
      if (typeof action.text !== 'string' || !action.text || action.text.length > 4096 || action.text.includes('\0')) {
        throw new Error('PILOT_INVALID_TEXT')
      }
      return { ...request, text: action.text, ...(action.verifyInput === true ? { verifyInput: true } : {}) }
    case 'scroll':
      if (!Number.isFinite(action.delta) || !action.delta || Math.abs(action.delta) > 120) {
        throw new Error('PILOT_INVALID_SCROLL')
      }
      request.lines = -Math.sign(action.delta) * Math.max(1, Math.round(Math.abs(action.delta)))
      break
    case 'drag':
      [request.toX, request.toY] = point(action.toX, action.toY)
      break
    case 'click':
    case 'doubleClick':
    case 'move':
      break
    default:
      throw new Error('PILOT_INVALID_ACTION')
  }
  if (action.targetId != null) request.targetId = action.targetId
  else if (action.type !== 'scroll' || action.x != null || action.y != null) {
    [request.x, request.y] = point(action.x, action.y)
  }
  return request
}

const cancelled = () => new DOMException('Mac desktop action cancelled', 'AbortError')

export function createMacDriver({ excludePid = process.pid, spawnProcess = spawn } = {}) {
  if (!Number.isSafeInteger(excludePid) || excludePid <= 0) throw new Error('PILOT_INVALID_PID')
  let worker
  let sent = 0
  let pending
  let disposed = false
  let seq = 0
  let observed
  function close(error = cancelled()) {
    const child = worker
    worker = undefined
    pending?.finish(error)
    if (!child) return
    // EOF prevents the next native action even if an AX query is still in flight.
    // Let an already dispatched key/mouse pair release before reaping a hung helper.
    child.stdin.end()
    const timer = setTimeout(() => child.kill(), 500)
    timer.unref()
    child.once('exit', () => clearTimeout(timer))
  }

  function start() {
    const child = spawnProcess('/usr/bin/osascript', ['-l', 'JavaScript', '-e', macProgram], {
      cwd: '/', shell: false, stdio: ['pipe', 'pipe', 'ignore'],
    })
    worker = child
    sent = 0
    const failed = () => {
      if (worker === child) close(new Error('PILOT_MAC_UNAVAILABLE'))
    }
    child.once('error', failed)
    child.once('close', failed)
    child.stdin.on('error', failed)
    const lines = createInterface({ input: child.stdout, crlfDelay: Infinity })
    lines.on('error', failed)
    lines.on('line', line => {
      if (worker !== child || !pending) return
      let reply
      try { reply = JSON.parse(line) } catch { return failed() }
      if (reply?.seq !== pending.seq) return failed()
      if (reply.ready === true) {
        child.stdin.write('1')
        return
      }
      if (typeof reply.error === 'string' && /^PILOT_[A-Z_]+$/.test(reply.error)) {
        pending.finish(new Error(reply.error))
      } else if (reply.result && typeof reply.result === 'object') {
        pending.finish(null, reply.result)
      } else failed()
    })
  }

  function send(request, signal) {
    if (disposed) return Promise.reject(new Error('PILOT_DISPOSED'))
    if (signal?.aborted) return Promise.reject(cancelled())
    if (pending) return Promise.reject(new Error('PILOT_BUSY'))
    // Do not keep an unbounded number of Core Foundation create/copy
    // references in a long-lived OSA runtime. IDs survive helper rotation.
    // Reserve a slot for focusing a listed native window in the same helper.
    if (worker && (sent >= 48 || (sent === 47 && request.type === 'listWindows'))) close()
    const body = JSON.stringify({ ...request, seq: ++seq, excludePid })
    return new Promise((resolve, reject) => {
      const abort = () => close()
      const timer = setTimeout(() => close(new Error('PILOT_MAC_TIMEOUT')), 6000)
      signal?.addEventListener('abort', abort, { once: true })
      pending = { seq, finish(error, value) {
        clearTimeout(timer)
        signal?.removeEventListener('abort', abort)
        pending = undefined
        if (error) reject(error)
        else resolve(value)
      } }
      try {
        if (!worker) start()
        sent++
        worker.stdin.write(String(Buffer.byteLength(body)).padStart(8, '0') + body)
      } catch {
        close(new Error('PILOT_MAC_UNAVAILABLE'))
      }
    })
  }

  const discovery = createWindowDiscovery(send, excludePid)
  return {
    listWindows: discovery.listWindows,
    focusWindow: discovery.focusWindow,
    async observe({ signal } = {}) {
      const snapshot = await send({ type: 'observe' }, signal)
      if (!snapshot.window?.id || !Array.isArray(snapshot.controls) || !Array.isArray(snapshot.windows)) {
        throw new Error('PILOT_NO_TARGET')
      }
      observed = {
        windowId: snapshot.window.id,
        windows: new Set(snapshot.windows.map(w => w.id)),
        controls: new Set(snapshot.controls.map(c => c.id)),
      }
      return snapshot
    },
    async act(action, { signal } = {}) {
      if (!observed || action?.windowId !== observed.windowId) throw new Error('PILOT_WINDOW_CHANGED')
      if (action.type === 'focus' && !observed.windows.has(action.id)) throw new Error('PILOT_INVALID_WINDOW')
      if (action.targetId != null && !observed.controls.has(action.targetId)) throw new Error('PILOT_TARGET_CHANGED')
      return send(encodeAction(action), signal)
    },
    async restore(id, { signal } = {}) {
      if (!observed || id !== observed.windowId) throw new Error('PILOT_WINDOW_CHANGED')
      return send({ type: 'restore', id }, signal)
    },
    stop() { discovery.reset(); close() },
    dispose() { disposed = true; discovery.reset(); observed = undefined; close() },
  }
}
