import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import http from 'node:http'
import test from 'node:test'

import { classifyMuxHttp, connectLoopbackWs } from '../src/host/muxForward.mjs'
import { decodeWsFrames, encodeWsFrame } from '../src/tunnel/wss.mjs'

const GUID = '258EAFA5-E914-47DA-95CA-C5AB0DC85B11'

test('classifyMuxHttp forwards POST /internal/v3/turn-cancel-if-queued and blocks unknown internal paths', () => {
  assert.equal(classifyMuxHttp('POST', '/internal/v3/turn-cancel-if-queued'), 'forward')
  assert.equal(classifyMuxHttp('POST', '/internal/v3/turn-reject-if-absent'), 'forward')
  assert.equal(classifyMuxHttp('GET', '/internal/v3/turn-dispatch-state'), 'forward')
  assert.equal(classifyMuxHttp('GET', '/healthz'), 'forward')
  assert.equal(classifyMuxHttp('POST', '/internal/v3/unknown-endpoint'), 'not_implemented')
  assert.equal(classifyMuxHttp('GET', '/api/file/secret'), 'not_implemented')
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
