/**
 * Desktop HTTP-over-mux origin: OPEN_HTTP → handler → RESPONSE_START / DATA+FIN / END.
 *
 * Differences from desktopMuxResponder.ts:
 *   - unknown type / decode failure fail-closed (GOAWAY + close)
 *   - 32-stream cap rejects with RESET STREAM_LIMIT
 *   - empty success body still sends HTTP_DATA + FLAG_FIN
 *   - HTTP_RESPONSE_START is required and sent before any DATA
 */

import {
  FLAG_FIN,
  FLAG_MORE,
  MAX_HTTP_BODY,
  MAX_STREAMS_PER_TUNNEL,
  MAX_WS_CHUNK_RAW_BYTES,
  MAX_WS_MESSAGE_BYTES,
  MuxProtocolError,
  MuxType,
  createMuxDecoder,
  encodeFrame,
  encodeJsonFrame,
  headersToList,
  isKnownMuxType,
  parseJsonPayload,
} from './mux.mjs'

export function notImplementedHandler() {
  return {
    status: 501,
    headers: [{ k: 'content-type', v: 'application/json' }],
    body: Buffer.from(JSON.stringify({ error: { code: 'NOT_IMPLEMENTED' } }), 'utf8'),
  }
}

export function attachMuxHttpServer({
  transport,
  handler,
  onFailClosed,
  onOpenWs,
  onHeartbeatAck,
  onGoaway,
  maxStreams = MAX_STREAMS_PER_TUNNEL,
  maxWsMessageBytes = MAX_WS_MESSAGE_BYTES,
}) {
  if (typeof handler !== 'function') {
    throw new Error('muxHttpServer requires handler(req) => res')
  }
  const decoder = createMuxDecoder()
  const streams = new Map()
  let closed = false
  let failReason = null

  const send = (buf) => {
    if (closed) return
    try { transport.send(buf) } catch { /* */ }
  }

  const failClosed = (err) => {
    if (closed) return
    closed = true
    failReason = err instanceof Error ? err : new MuxProtocolError('PROTOCOL', String(err))
    try {
      send(encodeJsonFrame(MuxType.GOAWAY, 0, { message: failReason.message.slice(0, 120) }))
    } catch { /* */ }
    for (const s of streams.values()) {
      if (s.timer) clearTimeout(s.timer)
      if (s.wsAssembly) s.wsAssembly = null
      try { s.destroy?.() } catch { /* */ }
    }
    streams.clear()
    try { transport.close(4001, failReason.message.slice(0, 120)) } catch { /* */ }
    onFailClosed?.(failReason)
  }

  const reset = (streamId, code, message) => {
    send(encodeJsonFrame(MuxType.RESET_STREAM, streamId, { code, message }))
    const s = streams.get(streamId)
    if (s?.timer) clearTimeout(s.timer)
    if (s?.wsAssembly) s.wsAssembly = null
    streams.delete(streamId)
  }

  const dropStream = (streamId) => {
    const s = streams.get(streamId)
    if (s?.timer) clearTimeout(s.timer)
    if (s?.wsAssembly) s.wsAssembly = null
    streams.delete(streamId)
  }

  const abortWsStream = (streamId, pending, resetCode, resetMsg, wsCode = 1009, wsReason = 'message_too_large') => {
    dropStream(streamId)
    if (pending) {
      pending.wsAssembly = null
      if (typeof pending.onMuxClose === 'function') {
        try { pending.onMuxClose({ code: wsCode, reason: wsReason }) } catch { /* */ }
      } else {
        try { pending.destroy?.() } catch { /* */ }
      }
    }
    send(encodeJsonFrame(MuxType.RESET_STREAM, streamId, { code: resetCode, message: resetMsg }))
  }

  async function finishHttp(streamId, pending) {
    if (pending.timer) {
      clearTimeout(pending.timer)
      pending.timer = null
    }
    pending.busy = true
    const body = Buffer.concat(pending.chunks)
    if (body.length > MAX_HTTP_BODY) {
      reset(streamId, 'BODY_TOO_LARGE', 'request body too large')
      return
    }
    let res
    try {
      res = await handler({
        method: pending.method,
        path: pending.path,
        headers: pending.headers,
        body,
        streamId,
        deadlineMs: pending.deadlineMs,
      })
    } catch {
      send(encodeJsonFrame(MuxType.HTTP_RESPONSE_START, streamId, {
        status: 502,
        headers: [],
      }))
      send(encodeFrame(MuxType.HTTP_END, 0, streamId, Buffer.alloc(0)))
      dropStream(streamId)
      return
    }
    if (closed || !streams.has(streamId)) return
    const status = Number(res?.status)
    if (!Number.isInteger(status) || status < 100 || status > 599) {
      reset(streamId, 'PROTOCOL', 'handler status required')
      return
    }
    const outBody = res.body == null
      ? Buffer.alloc(0)
      : Buffer.isBuffer(res.body) ? res.body : Buffer.from(String(res.body), 'utf8')
    if (outBody.length > MAX_HTTP_BODY) {
      reset(streamId, 'BODY_TOO_LARGE', 'response body too large')
      return
    }
    let startFrame
    try {
      startFrame = encodeJsonFrame(MuxType.HTTP_RESPONSE_START, streamId, {
        status,
        headers: headersToList(res.headers ?? []),
      })
    } catch (err) {
      reset(streamId, err?.code || 'BODY_TOO_LARGE', err?.message || 'response headers too large')
      return
    }
    send(startFrame)
    send(encodeFrame(MuxType.HTTP_DATA, FLAG_FIN, streamId, outBody))
    send(encodeFrame(MuxType.HTTP_END, 0, streamId, Buffer.alloc(0)))
    dropStream(streamId)
  }

  function onFrame(frame) {
    if (closed) return
    if (!isKnownMuxType(frame.type)) {
      reset(frame.streamId, 'PROTOCOL', `unknown type 0x${frame.type.toString(16)}`)
      failClosed(new MuxProtocolError('PROTOCOL', `unknown type ${frame.type}`, frame.streamId))
      return
    }
    if (frame.type === MuxType.GOAWAY) {
      onGoaway?.(frame)
      failClosed(new MuxProtocolError('GOAWAY', 'peer goaway', 0))
      return
    }
    if (frame.type === MuxType.HEARTBEAT_ACK) {
      onHeartbeatAck?.(frame)
      return
    }
    if (frame.type === MuxType.HEARTBEAT) {
      let payload = {}
      try {
        if (frame.payload.length) payload = parseJsonPayload(frame.payload)
      } catch (err) {
        failClosed(err)
        return
      }
      send(encodeJsonFrame(MuxType.HEARTBEAT_ACK, 0, { ts: payload.ts ?? Date.now(), serverNow: Date.now() }))
      return
    }
    if (frame.streamId === 0) {
      failClosed(new MuxProtocolError('PROTOCOL', 'streamId 0 reserved', 0))
      return
    }
    if (frame.type === MuxType.OPEN_HTTP) {
      if (frame.streamId % 2 === 0) {
        reset(frame.streamId, 'PROTOCOL', 'OPEN_HTTP streamId must be odd')
        return
      }
      if (streams.size >= maxStreams) {
        reset(frame.streamId, 'STREAM_LIMIT', 'max 32 streams')
        return
      }
      if (streams.has(frame.streamId)) {
        reset(frame.streamId, 'PROTOCOL', 'duplicate OPEN_HTTP')
        return
      }
      let obj
      try {
        obj = parseJsonPayload(frame.payload)
      } catch (err) {
        failClosed(err)
        return
      }
      const deadlineMs = typeof obj.deadlineMs === 'number' ? obj.deadlineMs : Date.now() + 30_000
      const waitMs = Math.max(1, deadlineMs - Date.now())
      const pending = {
        kind: 'http',
        method: String(obj.method ?? 'GET'),
        path: String(obj.path ?? '/'),
        headers: (obj.headers && typeof obj.headers === 'object' && !Array.isArray(obj.headers))
          ? obj.headers
          : {},
        chunks: [],
        bytes: 0,
        deadlineMs,
        timer: null,
      }
      pending.timer = setTimeout(() => {
        reset(frame.streamId, 'TIMEOUT', 'OPEN_HTTP deadline')
      }, waitMs)
      pending.timer.unref?.()
      streams.set(frame.streamId, pending)
      return
    }
    if (frame.type === MuxType.HTTP_DATA) {
      const pending = streams.get(frame.streamId)
      if (!pending || pending.kind !== 'http') {
        reset(frame.streamId, 'PROTOCOL', 'DATA for unknown stream')
        return
      }
      pending.bytes += frame.payload.length
      if (pending.bytes > MAX_HTTP_BODY) {
        reset(frame.streamId, 'BODY_TOO_LARGE', 'request body too large')
        return
      }
      pending.chunks.push(frame.payload)
      if (frame.flags & FLAG_FIN) {
        void finishHttp(frame.streamId, pending)
      }
      return
    }
    if (frame.type === MuxType.RESET_STREAM) {
      const s = streams.get(frame.streamId)
      dropStream(frame.streamId)
      try { s?.destroy?.() } catch { /* */ }
      return
    }
    if (frame.type === MuxType.OPEN_WS) {
      if (streams.size >= maxStreams) {
        reset(frame.streamId, 'STREAM_LIMIT', 'max 32 streams')
        return
      }
      let obj
      try {
        obj = parseJsonPayload(frame.payload)
      } catch (err) {
        failClosed(err)
        return
      }
      if (typeof onOpenWs === 'function') {
        const session = {
          kind: 'ws',
          path: String(obj.path ?? '/ws'),
          wsAssembly: null,
          sendData(opcode, data) {
            if (!streams.has(frame.streamId)) return
            const raw = Buffer.isBuffer(data)
              ? data
              : data instanceof Uint8Array
                ? Buffer.from(data.buffer, data.byteOffset, data.byteLength)
                : Buffer.from(String(data))
            if (raw.length > maxWsMessageBytes) {
              throw new MuxProtocolError(
                'BODY_TOO_LARGE',
                `ws message ${raw.length} > ${maxWsMessageBytes}`,
                frame.streamId,
              )
            }
            const op = Number(opcode) === 2 ? 2 : 1
            if (raw.length <= MAX_WS_CHUNK_RAW_BYTES) {
              send(encodeJsonFrame(MuxType.WS_DATA, frame.streamId, {
                opcode: op,
                data: raw.toString('base64'),
              }))
              return
            }
            for (let offset = 0; offset < raw.length; offset += MAX_WS_CHUNK_RAW_BYTES) {
              const end = Math.min(offset + MAX_WS_CHUNK_RAW_BYTES, raw.length)
              const more = end < raw.length
              send(encodeJsonFrame(
                MuxType.WS_DATA,
                frame.streamId,
                {
                  opcode: op,
                  data: raw.subarray(offset, end).toString('base64'),
                },
                more ? FLAG_MORE : 0,
              ))
            }
          },
          sendClose(code, reason) {
            if (!streams.has(frame.streamId)) return
            send(encodeJsonFrame(MuxType.WS_CLOSE, frame.streamId, { code, reason }))
            dropStream(frame.streamId)
          },
        }
        streams.set(frame.streamId, session)
        try {
          const handle = onOpenWs({
            streamId: frame.streamId,
            path: session.path,
            transport,
            session,
          })
          if (handle && typeof handle === 'object') {
            session.onMuxData = handle.onMuxData
            session.onMuxClose = handle.onMuxClose
            session.destroy = handle.destroy
          }
        } catch (err) {
          reset(frame.streamId, 'PROTOCOL', err.message)
        }
        return
      }
      reset(frame.streamId, 'NOT_IMPLEMENTED', 'OPEN_WS handler not attached')
      return
    }
    if (frame.type === MuxType.WS_DATA) {
      const pending = streams.get(frame.streamId)
      if (!pending || pending.kind !== 'ws') {
        reset(frame.streamId, 'PROTOCOL', 'WS frame for unknown stream')
        return
      }
      let payload = {}
      try {
        if (frame.payload.length) payload = parseJsonPayload(frame.payload)
      } catch (err) {
        failClosed(err)
        return
      }
      const chunk = Buffer.from(typeof payload.data === 'string' ? payload.data : '', 'base64')
      const opcode = Number(payload.opcode) === 2 ? 2 : 1
      const more = (frame.flags & FLAG_MORE) !== 0
      const existing = pending.wsAssembly

      if (more) {
        if (existing) {
          if (payload.opcode !== undefined && opcode !== existing.opcode) {
            abortWsStream(frame.streamId, pending, 'PROTOCOL', 'ws chunk opcode mismatch', 1002, 'ws_opcode_mismatch')
            return
          }
          const nextBytes = existing.bytes + chunk.length
          if (nextBytes > maxWsMessageBytes) {
            abortWsStream(frame.streamId, pending, 'BODY_TOO_LARGE', 'ws message too large', 1009, 'message_too_large')
            return
          }
          existing.chunks.push(chunk)
          existing.bytes = nextBytes
        } else {
          if (chunk.length > maxWsMessageBytes) {
            abortWsStream(frame.streamId, pending, 'BODY_TOO_LARGE', 'ws message too large', 1009, 'message_too_large')
            return
          }
          pending.wsAssembly = {
            opcode,
            chunks: [chunk],
            bytes: chunk.length,
          }
        }
        return
      }

      if (existing) {
        pending.wsAssembly = null
        if (payload.opcode !== undefined && opcode !== existing.opcode) {
          abortWsStream(frame.streamId, pending, 'PROTOCOL', 'ws chunk opcode mismatch', 1002, 'ws_opcode_mismatch')
          return
        }
        const totalBytes = existing.bytes + chunk.length
        if (totalBytes > maxWsMessageBytes) {
          abortWsStream(frame.streamId, pending, 'BODY_TOO_LARGE', 'ws message too large', 1009, 'message_too_large')
          return
        }
        existing.chunks.push(chunk)
        const assembled = Buffer.concat(existing.chunks, totalBytes)
        pending.onMuxData?.({
          opcode: existing.opcode,
          data: assembled.toString('base64'),
          raw: assembled,
        })
        return
      }

      if (chunk.length > maxWsMessageBytes) {
        abortWsStream(frame.streamId, pending, 'BODY_TOO_LARGE', 'ws message too large', 1009, 'message_too_large')
        return
      }
      pending.onMuxData?.({
        ...payload,
        opcode,
        raw: chunk,
      })
      return
    }
    if (frame.type === MuxType.WS_CLOSE) {
      const pending = streams.get(frame.streamId)
      if (!pending || pending.kind !== 'ws') {
        reset(frame.streamId, 'PROTOCOL', 'WS frame for unknown stream')
        return
      }
      let payload = {}
      try {
        if (frame.payload.length) payload = parseJsonPayload(frame.payload)
      } catch {
        payload = {}
      }
      dropStream(frame.streamId)
      if (typeof pending.onMuxClose === 'function') {
        pending.onMuxClose(payload)
      } else {
        pending.destroy?.()
      }
      return
    }
    reset(frame.streamId, 'PROTOCOL', `unexpected type ${frame.type}`)
  }

  const onMessage = (data, isBinary) => {
    if (closed) return
    if (isBinary === false) return
    let frames
    try {
      frames = decoder.push(data)
    } catch (err) {
      failClosed(err)
      return
    }
    for (const f of frames) onFrame(f)
  }
  const onClose = () => {
    if (closed) return
    closed = true
    for (const s of streams.values()) {
      if (s.timer) clearTimeout(s.timer)
      if (s.wsAssembly) s.wsAssembly = null
      try { s.destroy?.() } catch { /* */ }
    }
    streams.clear()
  }

  transport.on('message', onMessage)
  transport.on('close', onClose)

  return {
    get size() {
      return streams.size
    },
    get closed() {
      return closed
    },
    get failReason() {
      return failReason
    },
    sendHeartbeat(ts = Date.now()) {
      send(encodeJsonFrame(MuxType.HEARTBEAT, 0, { ts }))
    },
    goaway(message = 'goaway') {
      failClosed(new MuxProtocolError('GOAWAY', message, 0))
    },
    close() {
      if (closed) return
      closed = true
      for (const s of streams.values()) {
        if (s.timer) clearTimeout(s.timer)
        if (s.wsAssembly) s.wsAssembly = null
        try { s.destroy?.() } catch { /* */ }
      }
      streams.clear()
      try { transport.off?.('message', onMessage) } catch { /* */ }
      try { transport.off?.('close', onClose) } catch { /* */ }
    },
    pushBytes(buf) {
      onMessage(buf)
    },
  }
}
