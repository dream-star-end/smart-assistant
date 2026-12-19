/**
 * Minimal RFC6455 WebSocket client over Node https/tls.
 * Used so apps/desktop does not take a `ws` dependency. Client frames are masked.
 */

import { EventEmitter } from 'node:events'
import { createHash, randomBytes } from 'node:crypto'
import https from 'node:https'

const GUID = '258EAFA5-E914-47DA-95CA-C5AB0DC85B11'
// limit-registered: desktop.tunnel.default_max_ws_frame_bytes
export const DEFAULT_MAX_WS_FRAME_BYTES = 16 * 1024 * 1024
// limit-registered: desktop.tunnel.close_destroy_grace_ms
export const DEFAULT_CLOSE_DESTROY_GRACE_MS = 1_000
// limit-registered: desktop.tunnel.rfc6455_control_payload_bytes
const MAX_CONTROL_PAYLOAD_BYTES = 125

export class WssClientError extends Error {
  constructor(code, message, extra = {}) {
    super(message)
    this.name = 'WssClientError'
    this.code = code
    Object.assign(this, extra)
  }
}

function maskPayload(payload, key) {
  const out = Buffer.allocUnsafe(payload.length)
  for (let i = 0; i < payload.length; i++) out[i] = payload[i] ^ key[i & 3]
  return out
}

export function encodeWsFrame(opcode, payload, { masked = true, fin = true } = {}) {
  const body = Buffer.isBuffer(payload) ? payload : Buffer.from(payload)
  const len = body.length
  let headerLen = 2
  if (len >= 126 && len <= 0xffff) headerLen += 2
  else if (len > 0xffff) headerLen += 8
  if (masked) headerLen += 4
  const buf = Buffer.allocUnsafe(headerLen + len)
  buf[0] = (fin ? 0x80 : 0) | (opcode & 0x0f)
  let offset = 2
  if (len < 126) {
    buf[1] = (masked ? 0x80 : 0) | len
  } else if (len <= 0xffff) {
    buf[1] = (masked ? 0x80 : 0) | 126
    buf.writeUInt16BE(len, 2)
    offset = 4
  } else {
    buf[1] = (masked ? 0x80 : 0) | 127
    buf.writeBigUInt64BE(BigInt(len), 2)
    offset = 10
  }
  let data = body
  if (masked) {
    const key = randomBytes(4)
    key.copy(buf, offset)
    offset += 4
    data = maskPayload(body, key)
  }
  data.copy(buf, offset)
  return buf
}

export function decodeWsFrames(buf, { maxFrameBytes = DEFAULT_MAX_WS_FRAME_BYTES } = {}) {
  const limit = Number.isFinite(maxFrameBytes) && maxFrameBytes > 0
    ? Math.floor(maxFrameBytes)
    : DEFAULT_MAX_WS_FRAME_BYTES
  const bigLimit = BigInt(limit)
  const frames = []
  let offset = 0
  while (offset + 2 <= buf.length) {
    const b0 = buf[offset]
    const b1 = buf[offset + 1]
    const fin = (b0 & 0x80) !== 0
    const opcode = b0 & 0x0f
    const masked = (b1 & 0x80) !== 0
    let len = b1 & 0x7f
    let cursor = offset + 2
    if (len === 126) {
      if (cursor + 2 > buf.length) break
      len = buf.readUInt16BE(cursor)
      cursor += 2
    } else if (len === 127) {
      if (cursor + 8 > buf.length) break
      const big = buf.readBigUInt64BE(cursor)
      if (big > bigLimit) {
        throw new WssClientError('WS_FRAME_TOO_LARGE', `ws frame payload ${big} exceeds limit ${limit}`, {
          closeCode: 1009,
          reason: 'message_too_large',
        })
      }
      len = Number(big)
      cursor += 8
    }
    if (len > limit) {
      throw new WssClientError('WS_FRAME_TOO_LARGE', `ws frame payload ${len} exceeds limit ${limit}`, {
        closeCode: 1009,
        reason: 'message_too_large',
      })
    }
    let maskKey = null
    if (masked) {
      if (cursor + 4 > buf.length) break
      maskKey = buf.subarray(cursor, cursor + 4)
      cursor += 4
    }
    if (cursor + len > buf.length) break
    let payload = Buffer.from(buf.subarray(cursor, cursor + len))
    if (maskKey) payload = maskPayload(payload, maskKey)
    frames.push({ fin, opcode, payload })
    offset = cursor + len
  }
  return { frames, rest: offset === 0 ? buf : Buffer.from(buf.subarray(offset)) }
}

/**
 * RFC6455 §5.4/§5.5 frame reassembler & control-frame validator.
 * Shared by WssSocket, LoopbackWs, and TestWssConnection.
 */
export function createWsFrameReassembler({ maxMessageBytes = DEFAULT_MAX_WS_FRAME_BYTES } = {}) {
  const limit = Number.isFinite(maxMessageBytes) && maxMessageBytes > 0
    ? Math.floor(maxMessageBytes)
    : DEFAULT_MAX_WS_FRAME_BYTES
  let fragOpcode = null
  let fragChunks = []
  let fragBytes = 0

  const reset = () => {
    fragOpcode = null
    fragChunks = []
    fragBytes = 0
  }

  return {
    reset,
    push(frame) {
      const { fin, opcode, payload } = frame
      if (opcode >= 8) {
        if (opcode !== 8 && opcode !== 9 && opcode !== 10) {
          reset()
          throw new WssClientError('WS_PROTOCOL_ERROR', `reserved control opcode ${opcode}`, {
            closeCode: 1002,
            reason: 'protocol_error',
          })
        }
        if (!fin) {
          reset()
          throw new WssClientError('WS_PROTOCOL_ERROR', 'control frame must not be fragmented', {
            closeCode: 1002,
            reason: 'fragmented_control_frame',
          })
        }
        if (payload.length > MAX_CONTROL_PAYLOAD_BYTES) {
          reset()
          throw new WssClientError('WS_PROTOCOL_ERROR', `control frame payload ${payload.length} > 125`, {
            closeCode: 1002,
            reason: 'control_frame_too_large',
          })
        }
        return {
          kind: opcode === 8 ? 'close' : opcode === 9 ? 'ping' : 'pong',
          payload,
        }
      }

      if (opcode === 0) {
        if (fragOpcode === null) {
          throw new WssClientError('WS_PROTOCOL_ERROR', 'unexpected continuation frame', {
            closeCode: 1002,
            reason: 'unexpected_continuation',
          })
        }
        const nextBytes = fragBytes + payload.length
        if (nextBytes > limit) {
          reset()
          throw new WssClientError('WS_FRAME_TOO_LARGE', `reassembled message ${nextBytes} exceeds limit ${limit}`, {
            closeCode: 1009,
            reason: 'message_too_large',
          })
        }
        fragChunks.push(payload)
        fragBytes = nextBytes
        if (!fin) return null
        const isBinary = fragOpcode === 2
        const assembled = Buffer.concat(fragChunks, fragBytes)
        reset()
        return { kind: 'message', isBinary, payload: assembled }
      }

      if (opcode === 1 || opcode === 2) {
        if (fragOpcode !== null) {
          reset()
          throw new WssClientError('WS_PROTOCOL_ERROR', 'data frame received before fragmented message completed', {
            closeCode: 1002,
            reason: 'interleaved_data_frame',
          })
        }
        if (payload.length > limit) {
          throw new WssClientError('WS_FRAME_TOO_LARGE', `message ${payload.length} exceeds limit ${limit}`, {
            closeCode: 1009,
            reason: 'message_too_large',
          })
        }
        if (fin) {
          return { kind: 'message', isBinary: opcode === 2, payload }
        }
        fragOpcode = opcode
        fragChunks = [payload]
        fragBytes = payload.length
        return null
      }

      reset()
      throw new WssClientError('WS_PROTOCOL_ERROR', `reserved data opcode ${opcode}`, {
        closeCode: 1002,
        reason: 'protocol_error',
      })
    },
  }
}

function acceptFromKey(key) {
  return createHash('sha1').update(key + GUID).digest('base64')
}

export class WssSocket extends EventEmitter {
  constructor(
    socket,
    leftover = Buffer.alloc(0),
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
    this.readyState = 1
    socket.on('data', (chunk) => this._onData(chunk))
    socket.on('error', (err) => this._onSocketError(err))
    socket.on('close', () => {
      this._clearDestroyTimer()
      this._onPeerClose(1006, 'socket_close')
    })
    socket.on('end', () => this._onPeerClose(1006, 'socket_end'))
    if (this._buf.length > 0) {
      setImmediate(() => this._drainLeftover())
    }
  }

  _drainLeftover() {
    if (this._closed || this._buf.length === 0) return
    this._processBuf()
  }

  _clearDestroyTimer() {
    if (this._destroyTimer) {
      clearTimeout(this._destroyTimer)
      this._destroyTimer = null
    }
  }

  _onSocketError(err) {
    if (this._closed) {
      this._clearDestroyTimer()
      try { this._socket.destroy() } catch { /* */ }
      return
    }
    if (this.listenerCount('error') > 0) this.emit('error', err)
    this._finish(1006, err?.code || err?.message || 'socket_error', { destroy: true })
  }

  sendText(text) {
    this._send(1, Buffer.from(String(text), 'utf8'))
  }

  sendBinary(buf) {
    this._send(2, Buffer.isBuffer(buf) ? buf : Buffer.from(buf))
  }

  send(data, opts = {}) {
    const buf = Buffer.isBuffer(data) ? data : Buffer.from(data)
    if (opts.binary === false) this._send(1, buf)
    else this._send(2, buf)
  }

  ping(payload = Buffer.alloc(0)) {
    this._send(9, Buffer.isBuffer(payload) ? payload : Buffer.from(payload))
  }

  close(code = 1000, reason = '') {
    if (this._closed) return
    const closeCode = Number.isInteger(code) && code >= 1000 && code <= 4999 ? code : 1000
    const reasonText = String(reason ?? '')
    const why = Buffer.from(reasonText, 'utf8').subarray(0, 120)
    const payload = Buffer.allocUnsafe(2 + why.length)
    payload.writeUInt16BE(closeCode, 0)
    why.copy(payload, 2)
    try { this._send(8, payload) } catch { /* already dead */ }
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

  _send(opcode, payload) {
    if (this._closed || this._socket.destroyed) {
      throw new WssClientError('CLOSED', 'wss socket closed')
    }
    this._socket.write(encodeWsFrame(opcode, payload, { masked: true, fin: true }))
  }

  _failProtocol(err) {
    if (this._closed) return
    if (this.listenerCount('error') > 0) this.emit('error', err)
    const closeCode = err?.closeCode ?? (err?.code === 'WS_FRAME_TOO_LARGE' ? 1009 : 1002)
    const reason = err?.reason ?? (closeCode === 1009 ? 'message_too_large' : 'protocol_error')
    this.close(closeCode, reason)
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
      this._failProtocol(err)
      return
    }
    this._buf = Buffer.from(decoded.rest)
    for (const f of decoded.frames) {
      if (this._closed) return
      this._onFrame(f)
    }
  }

  _onFrame(frame) {
    let ev
    try {
      ev = this._reassembler.push(frame)
    } catch (err) {
      this._failProtocol(err)
      return
    }
    if (!ev) return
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
      try { this._send(10, ev.payload) } catch { /* */ }
      return
    }
    if (ev.kind === 'pong') return
    if (ev.kind === 'message') {
      this.emit('message', ev.payload, ev.isBinary)
    }
  }

  _onPeerClose(code, reason) {
    if (this._closed) return
    this._finish(code, reason, { destroy: true })
  }

  _finish(code, reason, { destroy = true } = {}) {
    if (this._closed) return
    this._closed = true
    this.readyState = 3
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
    this.emit('close', code, Buffer.from(String(reason ?? ''), 'utf8'))
  }
}

/**
 * Open a WSS connection. `tls` must already include rejectUnauthorized:true
 * and a real checkServerIdentity (see bootstrap.createOutboundTlsOptions).
 */
export function connectWss({
  url,
  tls,
  headers = {},
  timeoutMs = 15_000,
  maxFrameBytes = DEFAULT_MAX_WS_FRAME_BYTES,
  closeDestroyGraceMs = DEFAULT_CLOSE_DESTROY_GRACE_MS,
}) {
  const target = typeof url === 'string' ? new URL(url) : url
  if (target.protocol !== 'wss:' && target.protocol !== 'https:') {
    return Promise.reject(new WssClientError('TLS_REQUIRED', 'WSS URL required'))
  }
  if (!tls || tls.rejectUnauthorized !== true) {
    return Promise.reject(new WssClientError('TLS_REQUIRED', 'rejectUnauthorized must be true'))
  }
  if (typeof tls.checkServerIdentity !== 'function') {
    return Promise.reject(new WssClientError('TLS_REQUIRED', 'checkServerIdentity required'))
  }
  const key = randomBytes(16).toString('base64')
  const expectedAccept = acceptFromKey(key)
  const port = Number(target.port) || 443
  const reqHeaders = {
    Host: target.host,
    Connection: 'Upgrade',
    Upgrade: 'websocket',
    'Sec-WebSocket-Version': '13',
    'Sec-WebSocket-Key': key,
    ...headers,
  }
  return new Promise((resolve, reject) => {
    let settled = false
    const done = (err, sock) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      if (err) reject(err)
      else resolve(sock)
    }
    const timer = setTimeout(() => {
      req.destroy()
      done(new WssClientError('TIMEOUT', 'wss connect timeout'))
    }, timeoutMs)
    timer.unref?.()
    const req = https.request({
      hostname: target.hostname,
      port,
      path: `${target.pathname}${target.search}`,
      method: 'GET',
      headers: reqHeaders,
      servername: /^\d{1,3}(\.\d{1,3}){3}$/.test(target.hostname) ? undefined : target.hostname,
      ca: tls.ca,
      cert: tls.cert,
      key: tls.key,
      minVersion: tls.minVersion ?? 'TLSv1.3',
      maxVersion: tls.maxVersion ?? 'TLSv1.3',
      rejectUnauthorized: true,
      checkServerIdentity: tls.checkServerIdentity,
    })
    req.on('upgrade', (res, socket, head) => {
      const accept = res.headers['sec-websocket-accept']
      if (accept !== expectedAccept) {
        socket.destroy()
        done(new WssClientError('BAD_ACCEPT', 'sec-websocket-accept mismatch'))
        return
      }
      const leftover = head?.length ? Buffer.from(head) : Buffer.alloc(0)
      const ws = new WssSocket(socket, leftover, { maxFrameBytes, closeDestroyGraceMs })
      done(null, ws)
    })
    req.on('response', (res) => {
      const chunks = []
      res.on('data', (c) => chunks.push(c))
      res.on('end', () => {
        const body = Buffer.concat(chunks).toString('utf8').slice(0, 500)
        done(new WssClientError('HTTP_STATUS', `register upgrade HTTP ${res.statusCode}`, {
          status: res.statusCode,
          body,
        }))
      })
    })
    req.on('error', (err) => done(err))
    req.end()
  })
}

/** Tiny WSS server for tests (unmasked server frames, masked client frames). */
export function attachWssUpgrade(req, socket, head, { onOpen }) {
  const key = req.headers['sec-websocket-key']
  if (!key || String(req.headers.upgrade || '').toLowerCase() !== 'websocket') {
    socket.write('HTTP/1.1 400 Bad Request\r\nConnection: close\r\n\r\n')
    socket.destroy()
    return
  }
  const accept = acceptFromKey(String(key))
  socket.write(
    `HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ${accept}\r\n\r\n`,
  )
  const leftover = head?.length ? Buffer.from(head) : Buffer.alloc(0)
  const conn = new TestWssConnection(socket, leftover)
  onOpen(conn, req)
}

export class TestWssConnection extends EventEmitter {
  constructor(
    socket,
    leftover = Buffer.alloc(0),
    {
      maxFrameBytes = DEFAULT_MAX_WS_FRAME_BYTES,
      closeDestroyGraceMs = DEFAULT_CLOSE_DESTROY_GRACE_MS,
    } = {},
  ) {
    super()
    this._socket = socket
    this._buf = leftover.length ? leftover : Buffer.alloc(0)
    this._maxFrameBytes = maxFrameBytes
    this._closeDestroyGraceMs = closeDestroyGraceMs
    this._reassembler = createWsFrameReassembler({ maxMessageBytes: maxFrameBytes })
    this._destroyTimer = null
    this._closed = false
    socket.on('data', (chunk) => this._onData(chunk))
    socket.on('error', (err) => {
      if (this._closed) {
        this._clearDestroyTimer()
        try { this._socket.destroy() } catch { /* */ }
        return
      }
      if (this.listenerCount('error') > 0) this.emit('error', err)
      this._finish(1006, err?.code || err?.message || 'socket_error')
    })
    socket.on('close', () => {
      this._clearDestroyTimer()
      this._finish(1006, 'socket_close')
    })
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

  sendText(text) {
    this._send(1, Buffer.from(String(text), 'utf8'))
  }

  sendBinary(buf) {
    this._send(2, Buffer.isBuffer(buf) ? buf : Buffer.from(buf))
  }

  sendFrame(opcode, payload = Buffer.alloc(0), { fin = true } = {}) {
    if (this._closed || this._socket.destroyed) return
    this._socket.write(encodeWsFrame(opcode, payload, { masked: false, fin }))
  }

  close(code = 1000, reason = '') {
    if (this._closed) return
    const closeCode = Number.isInteger(code) && code >= 1000 && code <= 4999 ? code : 1000
    const reasonText = String(reason ?? '')
    const why = Buffer.from(reasonText, 'utf8').subarray(0, 120)
    const payload = Buffer.allocUnsafe(2 + why.length)
    payload.writeUInt16BE(closeCode, 0)
    why.copy(payload, 2)
    try { this._send(8, payload) } catch { /* */ }
    this._finish(closeCode, reasonText)
    try { this._socket.end() } catch { /* */ }
    if (!this._socket.destroyed) {
      this._destroyTimer = setTimeout(() => {
        this._destroyTimer = null
        try { this._socket.destroy() } catch { /* */ }
      }, this._closeDestroyGraceMs)
      this._destroyTimer.unref?.()
    }
  }

  terminate() {
    this._clearDestroyTimer()
    this._finish(1006, 'terminated')
    try { this._socket.destroy() } catch { /* */ }
  }

  _send(opcode, payload) {
    if (this._closed || this._socket.destroyed) return
    this._socket.write(encodeWsFrame(opcode, payload, { masked: false, fin: true }))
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
      if (this.listenerCount('error') > 0) this.emit('error', err)
      this.close(err?.closeCode ?? 1002, err?.reason ?? 'protocol_error')
      return
    }
    this._buf = Buffer.from(decoded.rest)
    for (const f of decoded.frames) {
      if (this._closed) return
      let ev
      try {
        ev = this._reassembler.push(f)
      } catch (err) {
        if (this.listenerCount('error') > 0) this.emit('error', err)
        this.close(err?.closeCode ?? 1002, err?.reason ?? 'protocol_error')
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
        this._finish(code, reason)
        try { this._socket.end() } catch { /* */ }
        return
      }
      if (ev.kind === 'ping') {
        try { this._send(10, ev.payload) } catch { /* */ }
        continue
      }
      if (ev.kind === 'pong') continue
      if (ev.kind === 'message') this.emit('message', ev.payload, ev.isBinary)
    }
  }

  _finish(code, reason) {
    if (this._closed) return
    this._closed = true
    this._buf = Buffer.alloc(0)
    this._reassembler.reset()
    this.emit('close', code, Buffer.from(String(reason ?? ''), 'utf8'))
  }
}

