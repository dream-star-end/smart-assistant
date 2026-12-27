import http from 'node:http'
import { EventEmitter } from 'node:events'
import { createHash, randomBytes } from 'node:crypto'
import { LOCAL_BRIDGE_HEADER, LOCAL_BRIDGE_HEADER_CANON } from './tokens.mjs'
import {
  DEFAULT_CLOSE_DESTROY_GRACE_MS,
  DEFAULT_MAX_WS_FRAME_BYTES,
  createWsFrameReassembler,
  decodeWsFrames,
  encodeWsFrame,
} from '../tunnel/wss.mjs'

const GUID = '258EAFA5-E914-47DA-95CA-C5AB0DC85B11'
const HOP = new Set([
  'connection',
  'keep-alive',
  'proxy-authenticate',
  'proxy-authorization',
  'te',
  'trailer',
  'transfer-encoding',
  'upgrade',
  'host',
  LOCAL_BRIDGE_HEADER,
  'x-openclaude-bridge-nonce',
])

const FORWARD_HTTP = new Set([
  'GET /healthz',
  'POST /internal/v3/turn-reject-if-absent',
  'POST /internal/v3/turn-cancel-if-queued',
  'GET /internal/v3/turn-dispatch-state',
])

const NOT_IMPLEMENTED_PREFIXES = [
  '/api/file',
  '/api/media/',
  '/internal/v3/runtime-recycle-drain',
  '/internal/v3/engine-preheat',
  '/internal/v3/wechat-inbound',
  '/internal/v3/qq-inbound',
]

export function classifyMuxHttp(method, path) {
  const pathname = String(path || '/').split('?')[0]
  const key = `${String(method || 'GET').toUpperCase()} ${pathname}`
  if (FORWARD_HTTP.has(key)) return 'forward'
  for (const prefix of NOT_IMPLEMENTED_PREFIXES) {
    if (pathname === prefix || pathname.startsWith(prefix)) return 'not_implemented'
  }
  if (pathname.startsWith('/internal/')) return 'not_implemented'
  return 'forward'
}

/**
 * Stamp the loopback request with the process-lifetime local-bridge token.
 * Incoming mux headers named X-OpenClaude-Local-Bridge are hop-stripped first
 * so a remote peer cannot supply the secret; we then set the canonical name
 * that gateway `checkLocalBridge` reads (`x-openclaude-local-bridge`).
 */
export function applyLocalBridgeHeaders(headers, localBridgeToken) {
  const out = { ...headers }
  delete out[LOCAL_BRIDGE_HEADER]
  delete out[LOCAL_BRIDGE_HEADER_CANON]
  Reflect.deleteProperty(out, 'X-Openclaude-Local-Bridge')
  out[LOCAL_BRIDGE_HEADER_CANON] = localBridgeToken
  return out
}

function headersToNode(headers) {
  const out = {}
  if (!headers) return out
  if (Array.isArray(headers)) {
    for (const item of headers) {
      const k = String(item.k ?? item[0] ?? '').toLowerCase()
      const v = item.v ?? item[1]
      if (!k || HOP.has(k)) continue
      out[k] = v
    }
    return out
  }
  for (const [key, value] of Object.entries(headers)) {
    const k = String(key).toLowerCase()
    if (HOP.has(k) || value == null) continue
    out[k] = value
  }
  return out
}

function notImplemented(pathname = '') {
  const pathLabel = String(pathname || '').split('?')[0]
  const message = pathLabel.startsWith('/api/file') || pathLabel.startsWith('/api/media/')
    ? '该文件或媒体操作暂不支持通过本机直连处理，请改用云端模式或稍后重试'
    : '当前本机模式暂不支持该功能，请切换至云端模式后重试'
  return {
    status: 501,
    headers: [{ k: 'content-type', v: 'application/json; charset=utf-8' }],
    body: Buffer.from(JSON.stringify({
      error: {
        code: 'NOT_IMPLEMENTED',
        message,
        fallbackHint: 'cloud',
        ...(pathLabel ? { path: pathLabel } : {}),
      },
    }), 'utf8'),
  }
}

export function createMuxHttpForwarder({
  gatewayPort,
  localBridgeToken,
  timeoutMs = 15_000,
  onGatewayFrame,
  onClientFrame,
}) {
  async function handler(req) {
    const decision = classifyMuxHttp(req.method, req.path)
    if (decision === 'not_implemented') return notImplemented(req.path)
    const path = req.path || '/'
    const headers = applyLocalBridgeHeaders(headersToNode(req.headers), localBridgeToken)
    headers.host = `127.0.0.1:${gatewayPort}`
    const body = req.body?.length ? req.body : null
    if (body) headers['content-length'] = String(body.length)
    return await new Promise((resolve) => {
      const timer = setTimeout(() => {
        resolve({
          status: 504,
          headers: [{ k: 'content-type', v: 'application/json; charset=utf-8' }],
          body: Buffer.from(JSON.stringify({
            error: { code: 'TIMEOUT', message: '本机服务响应超时，请稍后重试' },
          }), 'utf8'),
        })
      }, timeoutMs)
      timer.unref?.()
      const upstream = http.request({
        host: '127.0.0.1',
        port: gatewayPort,
        path,
        method: req.method || 'GET',
        headers,
      }, (res) => {
        const chunks = []
        res.on('data', (c) => chunks.push(c))
        res.on('end', () => {
          clearTimeout(timer)
          const outHeaders = []
          for (const [k, v] of Object.entries(res.headers)) {
            if (v == null) continue
            outHeaders.push({ k, v: Array.isArray(v) ? v.join(', ') : String(v) })
          }
          resolve({
            status: res.statusCode || 502,
            headers: outHeaders,
            body: Buffer.concat(chunks),
          })
        })
      })
      upstream.on('error', () => {
        clearTimeout(timer)
        resolve({
          status: 502,
          headers: [{ k: 'content-type', v: 'application/json' }],
          body: Buffer.from(JSON.stringify({ error: { code: 'GATEWAY_UNREACHABLE' } })),
        })
      })
      if (body) upstream.end(body)
      else upstream.end()
    })
  }

  function onOpenWs({ streamId, path, session }) {
    const pathname = String(path || '/ws').split('?')[0]
    if (pathname !== '/ws') {
      throw new Error('OPEN_WS path not implemented')
    }
    const ws = connectLoopbackWs({
      port: gatewayPort,
      path: path || '/ws',
      localBridgeToken,
    })
    let streamClosed = false
    const closeMuxStream = (code, reason) => {
      if (streamClosed) return
      streamClosed = true
      try { session.sendClose(code, reason) } catch { /* */ }
    }
    ws.on('open', () => {})
    ws.on('message', (data, isBinary) => {
      let forward = true
      try {
        const decision = onGatewayFrame?.(data, isBinary, {
          sendJson(frame) {
            ws.send(1, Buffer.from(JSON.stringify(frame)))
          },
        })
        if (decision === false) forward = false
        if (Buffer.isBuffer(decision)) data = decision
      } catch { return } // Never forward an unchecked permission frame.
      if (forward) {
        try {
          session.sendData(isBinary ? 2 : 1, data)
        } catch (err) {
          const isTooLarge = err?.code === 'BODY_TOO_LARGE'
          const code = isTooLarge ? 1009 : 1011
          const reason = isTooLarge ? 'message_too_large' : 'mux_send_error'
          try { ws.close(code, reason) } catch { /* */ }
          closeMuxStream(code, reason)
        }
      }
    })
    ws.on('close', (code, reason) => {
      closeMuxStream(code || 1000, reason || '')
    })
    ws.on('error', () => {
      closeMuxStream(1011, 'gateway_ws_error')
    })
    return {
      onMuxData(obj) {
        const opcode = Number(obj.opcode) === 2 ? 2 : 1
        const buf = Buffer.isBuffer(obj.raw) ? obj.raw : Buffer.from(String(obj.data || ''), 'base64')
        try {
          if (onClientFrame?.(buf, opcode === 2) === false) return
        } catch { return }
        ws.send(opcode, buf)
      },
      onMuxClose(obj) {
        streamClosed = true
        ws.close(Number(obj.code) || 1000, obj.reason || '')
      },
      destroy() {
        streamClosed = true
        ws.terminate()
      },
    }
  }

  return { handler, onOpenWs }
}

export class LoopbackWs extends EventEmitter {
  constructor(
    socket,
    leftover,
    {
      maxFrameBytes = DEFAULT_MAX_WS_FRAME_BYTES,
      closeDestroyGraceMs = DEFAULT_CLOSE_DESTROY_GRACE_MS,
    } = {},
  ) {
    super()
    this._socket = socket
    this._buf = leftover?.length ? Buffer.from(leftover) : Buffer.alloc(0)
    this._maxFrameBytes = maxFrameBytes
    this._closeDestroyGraceMs = closeDestroyGraceMs
    this._reassembler = createWsFrameReassembler({ maxMessageBytes: maxFrameBytes })
    this._destroyTimer = null
    this._closed = false
    socket.on('data', (chunk) => this._onData(chunk))
    socket.on('error', () => {
      this._clearDestroyTimer()
      this.terminate()
    })
    socket.on('close', () => {
      this._clearDestroyTimer()
      this._finish(1006, 'socket_close', { destroy: true })
    })
    socket.on('end', () => this._finish(1006, 'socket_end', { destroy: true }))
    if (this._buf.length > 0) {
      setImmediate(() => this._processBuf())
    }
  }

  _clearDestroyTimer() {
    if (this._destroyTimer) {
      clearTimeout(this._destroyTimer)
      this._destroyTimer = null
    }
  }

  send(opcode, payload) {
    if (this._closed || this._socket.destroyed) return
    this._socket.write(encodeWsFrame(opcode, payload, { masked: true, fin: true }))
  }

  close(code = 1000, reason = '') {
    if (this._closed) return
    const closeCode = Number.isInteger(code) && code >= 1000 && code <= 4999 ? code : 1000
    const reasonText = String(reason ?? '')
    const why = Buffer.from(reasonText, 'utf8').subarray(0, 120)
    const payload = Buffer.allocUnsafe(2 + why.length)
    payload.writeUInt16BE(closeCode, 0)
    why.copy(payload, 2)
    try { this.send(8, payload) } catch { /* */ }
    this._finish(closeCode, reasonText, { destroy: false })
  }

  terminate() {
    this._clearDestroyTimer()
    if (!this._closed) {
      this._finish(1006, 'terminated', { destroy: true })
    } else {
      try { this._socket.destroy() } catch { /* */ }
    }
  }

  _onData(chunk) {
    if (this._closed) return
    this._buf = this._buf.length === 0 ? Buffer.from(chunk) : Buffer.concat([this._buf, chunk])
    this._processBuf()
  }

  _processBuf() {
    if (this._closed || this._buf.length === 0) return
    let decoded
    try {
      decoded = decodeWsFrames(this._buf, { maxFrameBytes: this._maxFrameBytes })
    } catch (err) {
      const code = err?.closeCode ?? (err?.code === 'WS_FRAME_TOO_LARGE' ? 1009 : 1002)
      const reason = err?.reason ?? (code === 1009 ? 'message_too_large' : 'protocol_error')
      this.close(code, reason)
      return
    }
    this._buf = Buffer.from(decoded.rest)
    for (const f of decoded.frames) {
      if (this._closed) return
      let ev
      try {
        ev = this._reassembler.push(f)
      } catch (err) {
        const code = err?.closeCode ?? (err?.code === 'WS_FRAME_TOO_LARGE' ? 1009 : 1002)
        const reason = err?.reason ?? (code === 1009 ? 'message_too_large' : 'protocol_error')
        this.close(code, reason)
        return
      }
      if (!ev) continue
      if (ev.kind === 'close') {
        let code = 1005
        let reason = ''
        if (ev.payload.length >= 2) {
          code = ev.payload.readUInt16BE(0)
          reason = ev.payload.subarray(2).toString('utf8')
        }
        this._finish(code, reason, { destroy: false })
        return
      }
      if (ev.kind === 'ping') {
        try { this.send(10, ev.payload) } catch { /* */ }
        continue
      }
      if (ev.kind === 'pong') continue
      if (ev.kind === 'message') this.emit('message', ev.payload, ev.isBinary)
    }
  }

  _finish(code, reason, { destroy = true } = {}) {
    if (this._closed) return
    this._closed = true
    this._buf = Buffer.alloc(0)
    this._reassembler.reset()
    if (destroy) {
      this._clearDestroyTimer()
      try { this._socket.destroy() } catch { /* */ }
    } else {
      try { this._socket.end() } catch { /* */ }
      if (!this._socket.destroyed) {
        this._destroyTimer = setTimeout(() => {
          this._destroyTimer = null
          try { this._socket.destroy() } catch { /* */ }
        }, this._closeDestroyGraceMs)
        this._destroyTimer.unref?.()
      }
    }
    this.emit('close', code, reason)
  }
}

export function connectLoopbackWs({
  port,
  path,
  localBridgeToken,
  timeoutMs = 5_000,
  maxQueuedFrames = 1024,
  maxFrameBytes = DEFAULT_MAX_WS_FRAME_BYTES,
  closeDestroyGraceMs = DEFAULT_CLOSE_DESTROY_GRACE_MS,
}) {
  const key = randomBytes(16).toString('base64')
  const expectedAccept = createHash('sha1').update(key + GUID).digest('base64')
  const emitter = new EventEmitter()
  let pendingFrames = []
  let closed = false
  let opened = false
  const headers = applyLocalBridgeHeaders({
    host: `127.0.0.1:${port}`,
    connection: 'Upgrade',
    upgrade: 'websocket',
    'sec-websocket-version': '13',
    'sec-websocket-key': key,
  }, localBridgeToken)
  const req = http.request({
    host: '127.0.0.1',
    port,
    path,
    method: 'GET',
    headers,
  })
  const failAndClear = (err) => {
    closed = true
    pendingFrames = []
    emitter.emit('error', err)
  }
  const timer = setTimeout(() => {
    req.destroy()
    failAndClear(new Error('ws connect timeout'))
  }, timeoutMs)
  timer.unref?.()
  req.on('upgrade', (res, socket, head) => {
    clearTimeout(timer)
    if (closed) {
      socket.destroy()
      return
    }
    if (res.headers['sec-websocket-accept'] !== expectedAccept) {
      socket.destroy()
      failAndClear(new Error('sec-websocket-accept mismatch'))
      return
    }
    const ws = new LoopbackWs(socket, head, { maxFrameBytes, closeDestroyGraceMs })
    opened = true
    emitter.send = (opcode, payload) => ws.send(opcode, payload)
    emitter.close = (code, reason) => {
      closed = true
      pendingFrames = []
      ws.close(code, reason)
    }
    emitter.terminate = () => {
      closed = true
      pendingFrames = []
      ws.terminate()
    }
    ws.on('message', (d, b) => emitter.emit('message', d, b))
    ws.on('close', (c, r) => {
      closed = true
      pendingFrames = []
      emitter.emit('close', c, r)
    })
    const queued = pendingFrames
    pendingFrames = []
    for (const frame of queued) {
      ws.send(frame.opcode, frame.payload)
    }
    emitter.emit('open')
  })
  req.on('response', (res) => {
    clearTimeout(timer)
    res.resume()
    failAndClear(new Error(`ws upgrade HTTP ${res.statusCode}`))
  })
  req.on('error', (err) => {
    clearTimeout(timer)
    failAndClear(err)
  })
  req.end()
  emitter.send = (opcode, payload) => {
    if (closed || opened) return
    if (pendingFrames.length >= maxQueuedFrames) return
    pendingFrames.push({
      opcode,
      payload: Buffer.isBuffer(payload) ? Buffer.from(payload) : Buffer.from(payload || ''),
    })
  }
  emitter.close = () => {
    closed = true
    pendingFrames = []
    try { req.destroy() } catch { /* */ }
  }
  emitter.terminate = () => {
    closed = true
    pendingFrames = []
    try { req.destroy() } catch { /* */ }
  }
  return emitter
}
