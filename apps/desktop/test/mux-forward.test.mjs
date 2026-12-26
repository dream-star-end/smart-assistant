import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import http from 'node:http'
import test from 'node:test'

import { classifyMuxHttp, connectLoopbackWs, createMuxHttpForwarder } from '../src/host/muxForward.mjs'
import {
  FLAG_FIN,
  FLAG_MORE,
  MAX_FRAME_PAYLOAD,
  MuxType,
  createMuxLoopbackPair,
  decodeFrames,
  encodeFrame,
  encodeJsonFrame,
  parseJsonPayload,
} from '../src/tunnel/mux.mjs'
import { attachMuxHttpServer } from '../src/tunnel/muxHttpServer.mjs'
import { decodeWsFrames, encodeWsFrame } from '../src/tunnel/wss.mjs'

const GUID = '258EAFA5-E914-47DA-95CA-C5AB0DC85B11'

test('classifyMuxHttp forwards POST /internal/v3/turn-cancel-if-queued and blocks unknown internal paths', async () => {
  assert.equal(classifyMuxHttp('POST', '/internal/v3/turn-cancel-if-queued'), 'forward')
  assert.equal(classifyMuxHttp('POST', '/internal/v3/turn-reject-if-absent'), 'forward')
  assert.equal(classifyMuxHttp('GET', '/internal/v3/turn-dispatch-state'), 'forward')
  assert.equal(classifyMuxHttp('GET', '/healthz'), 'forward')
  assert.equal(classifyMuxHttp('POST', '/internal/v3/unknown-endpoint'), 'not_implemented')
  assert.equal(classifyMuxHttp('GET', '/api/file/secret'), 'not_implemented')
  const forwarder = createMuxHttpForwarder({ gatewayPort: 1, localBridgeToken: 'tok' })
  const res = await forwarder.handler({ method: 'GET', path: '/api/file/secret' })
  assert.equal(res.status, 501)
  const payload = JSON.parse(res.body.toString('utf8'))
  assert.equal(payload.error.code, 'NOT_IMPLEMENTED')
  assert.match(payload.error.message, /文件或媒体/)
  assert.equal(payload.error.fallbackHint, 'cloud')
})

test('connectLoopbackWs buffers frames sent before HTTP upgrade open and flushes in FIFO order', async () => {
  const received = []
  let serverSocket = null
  const server = http.createServer()
  server.on('upgrade', (req, socket) => {
    serverSocket = socket
    // Deliberately delay upgrade response so client queues multiple frames pre-open.
    setTimeout(() => {
      const key = req.headers['sec-websocket-key']
      const accept = createHash('sha1').update(`${key}${GUID}`).digest('base64')
      socket.write(
        'HTTP/1.1 101 Switching Protocols\r\n'
        + 'Upgrade: websocket\r\n'
        + 'Connection: Upgrade\r\n'
        + `Sec-WebSocket-Accept: ${accept}\r\n\r\n`,
      )
      let buf = Buffer.alloc(0)
      socket.on('data', (chunk) => {
        buf = Buffer.concat([buf, chunk])
        const decoded = decodeWsFrames(buf)
        buf = Buffer.from(decoded.rest)
        for (const frame of decoded.frames) {
          if (frame.opcode === 1) {
            received.push(frame.payload.toString('utf8'))
            if (received.length === 3) {
              socket.write(encodeWsFrame(1, Buffer.from('ack-all'), { masked: false, fin: true }))
            }
          }
        }
      })
    }, 60)
  })
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
  const port = server.address().port
  try {
    const ws = connectLoopbackWs({ port, path: '/ws', localBridgeToken: 'tok-1', timeoutMs: 3_000 })
    // Send two frames immediately BEFORE upgrade completes
    ws.send(1, Buffer.from('frame-1'))
    ws.send(1, Buffer.from('frame-2'))
    let opened = false
    ws.once('open', () => {
      opened = true
      ws.send(1, Buffer.from('frame-3'))
    })
    const reply = await new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error('timeout waiting for ack')), 3_000)
      ws.once('message', (data) => {
        clearTimeout(timer)
        resolve(Buffer.from(data).toString('utf8'))
      })
      ws.once('error', (err) => {
        clearTimeout(timer)
        reject(err)
      })
    })
    assert.equal(opened, true)
    assert.equal(reply, 'ack-all')
    assert.deepEqual(received, ['frame-1', 'frame-2', 'frame-3'])
    ws.close(1000, 'done')
  } finally {
    try { serverSocket?.destroy() } catch { /* */ }
    await new Promise((r) => server.close(r))
  }
})

test('connectLoopbackWs clears queued frames on upgrade HTTP rejection error', async () => {
  const server = http.createServer((_req, res) => {
    res.writeHead(401)
    res.end('unauthorized')
  })
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
  const port = server.address().port
  try {
    const ws = connectLoopbackWs({ port, path: '/ws', localBridgeToken: 'bad', timeoutMs: 2_000 })
    ws.send(1, Buffer.from('queued-before-401'))
    const err = await new Promise((resolve) => {
      ws.once('error', resolve)
    })
    assert.match(err.message, /401/)
  } finally {
    await new Promise((r) => server.close(r))
  }
})

test('createMuxHttpForwarder isolates oversized gateway WS message without crashing Host and sends 1009 close', async () => {
  const closeFrames = []
  let serverSocket = null
  const server = http.createServer((req, res) => {
    res.writeHead(200, { 'content-type': 'text/plain' })
    res.end('healthy')
  })
  server.on('upgrade', (req, socket) => {
    serverSocket = socket
    const key = req.headers['sec-websocket-key']
    const accept = createHash('sha1').update(`${key}${GUID}`).digest('base64')
    socket.write(
      'HTTP/1.1 101 Switching Protocols\r\n'
      + 'Upgrade: websocket\r\n'
      + 'Connection: Upgrade\r\n'
      + `Sec-WebSocket-Accept: ${accept}\r\n\r\n`,
    )
    let buf = Buffer.alloc(0)
    socket.on('data', (chunk) => {
      buf = Buffer.concat([buf, chunk])
      const decoded = decodeWsFrames(buf)
      buf = Buffer.from(decoded.rest)
      for (const frame of decoded.frames) {
        if (frame.opcode === 8) {
          const code = frame.payload.length >= 2 ? frame.payload.readUInt16BE(0) : 1005
          const reason = frame.payload.length >= 2 ? frame.payload.subarray(2).toString('utf8') : ''
          closeFrames.push({ code, reason })
          socket.end()
        }
      }
    })
    // Push an oversized 20KiB message (> 16KiB configured cap)
    setTimeout(() => {
      if (!socket.destroyed) {
        socket.write(encodeWsFrame(1, Buffer.alloc(20 * 1024, 0x61), { masked: false, fin: true }))
      }
    }, 25)
  })
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
  const port = server.address().port

  const pair = createMuxLoopbackPair()
  const muxFrames = []
  pair.master.on('message', (raw) => {
    const decoded = decodeFrames(raw)
    muxFrames.push(...decoded.frames)
  })

  try {
    const forwarder = createMuxHttpForwarder({
      gatewayPort: port,
      localBridgeToken: 'tok-oversize',
    })
    const muxServer = attachMuxHttpServer({
      transport: pair.desktop,
      handler: forwarder.handler,
      onOpenWs: forwarder.onOpenWs,
      maxWsMessageBytes: 16 * 1024,
    })

    pair.master.send(encodeJsonFrame(MuxType.OPEN_WS, 1, { path: '/ws' }))
    const deadline = Date.now() + 2_000
    while (
      (closeFrames.length === 0 || !muxFrames.some((f) => f.streamId === 1 && f.type === MuxType.WS_CLOSE))
      && Date.now() < deadline
    ) {
      await new Promise((r) => setTimeout(r, 15))
    }

    assert.equal(closeFrames.length, 1)
    assert.deepEqual(closeFrames[0], { code: 1009, reason: 'message_too_large' })

    const wsCloses = muxFrames.filter((f) => f.streamId === 1 && f.type === MuxType.WS_CLOSE)
    assert.equal(wsCloses.length, 1)
    assert.deepEqual(parseJsonPayload(wsCloses[0].payload), { code: 1009, reason: 'message_too_large' })

    // Tunnel and HTTP forwarding remain alive after the isolated WS stream closed
    assert.equal(muxServer.closed, false)
    pair.master.send(encodeJsonFrame(MuxType.OPEN_HTTP, 3, {
      method: 'GET', path: '/healthz', headers: {}, deadlineMs: Date.now() + 2_000,
    }))
    pair.master.send(encodeFrame(MuxType.HTTP_DATA, FLAG_FIN, 3, Buffer.alloc(0)))
    const httpDeadline = Date.now() + 2_000
    while (!muxFrames.some((f) => f.streamId === 3 && f.type === MuxType.HTTP_END) && Date.now() < httpDeadline) {
      await new Promise((r) => setTimeout(r, 15))
    }
    const httpData = muxFrames.find((f) => f.streamId === 3 && f.type === MuxType.HTTP_DATA)
    assert.ok(httpData)
    assert.equal(httpData.payload.toString('utf8'), 'healthy')
    assert.equal(muxFrames.filter((f) => f.streamId === 3 && f.type === MuxType.HTTP_END).length, 1)
    assert.equal(closeFrames.length, 1)
    assert.equal(muxFrames.filter((f) => f.streamId === 1 && f.type === MuxType.WS_CLOSE).length, 1)
    muxServer.close()
  } finally {
    try { serverSocket?.destroy() } catch { /* */ }
    await new Promise((r) => server.close(r))
  }
})

test('createMuxHttpForwarder forwards 120KiB gateway WS message via chunked WS_DATA frames', async () => {
  const bigPayload = Buffer.from('A'.repeat(120 * 1024), 'utf8')
  let serverSocket = null
  const server = http.createServer()
  server.on('upgrade', (req, socket) => {
    serverSocket = socket
    const key = req.headers['sec-websocket-key']
    const accept = createHash('sha1').update(`${key}${GUID}`).digest('base64')
    socket.write(
      'HTTP/1.1 101 Switching Protocols\r\n'
      + 'Upgrade: websocket\r\n'
      + 'Connection: Upgrade\r\n'
      + `Sec-WebSocket-Accept: ${accept}\r\n\r\n`,
    )
    setTimeout(() => {
      if (!socket.destroyed) {
        socket.write(encodeWsFrame(1, bigPayload, { masked: false, fin: true }))
      }
    }, 20)
  })
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
  const port = server.address().port

  const pair = createMuxLoopbackPair()
  const wsDataFrames = []
  pair.master.on('message', (raw) => {
    for (const f of decodeFrames(raw).frames) {
      if (f.type === MuxType.WS_DATA) wsDataFrames.push(f)
    }
  })

  try {
    const forwarder = createMuxHttpForwarder({
      gatewayPort: port,
      localBridgeToken: 'tok-big',
    })
    const muxServer = attachMuxHttpServer({
      transport: pair.desktop,
      handler: forwarder.handler,
      onOpenWs: forwarder.onOpenWs,
    })

    pair.master.send(encodeJsonFrame(MuxType.OPEN_WS, 1, { path: '/ws' }))
    const deadline = Date.now() + 2_000
    while (
      (wsDataFrames.length === 0 || (wsDataFrames.at(-1).flags & FLAG_MORE) !== 0)
      && Date.now() < deadline
    ) {
      await new Promise((r) => setTimeout(r, 15))
    }

    assert.ok(wsDataFrames.length >= 3, `expected >=3 chunks, got ${wsDataFrames.length}`)
    for (let i = 0; i < wsDataFrames.length; i++) {
      assert.ok(wsDataFrames[i].payload.length <= MAX_FRAME_PAYLOAD)
      assert.equal(wsDataFrames[i].flags, i < wsDataFrames.length - 1 ? FLAG_MORE : 0)
    }
    const reassembled = Buffer.concat(
      wsDataFrames.map((f) => Buffer.from(parseJsonPayload(f.payload).data, 'base64')),
    )
    assert.deepEqual(reassembled, bigPayload)
    muxServer.close()
  } finally {
    try { serverSocket?.destroy() } catch { /* */ }
    await new Promise((r) => server.close(r))
  }
})
