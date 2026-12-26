import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import fs from 'node:fs'
import http from 'node:http'
import https from 'node:https'
import net from 'node:net'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import test from 'node:test'

import {
  createOutboundTlsOptions,
  spkiSha256Base64FromPem,
} from '../src/tunnel/bootstrap.mjs'
import {
  WssClientError,
  WssSocket,
  attachWssUpgrade,
  connectWss,
  decodeWsFrames,
  encodeWsFrame,
} from '../src/tunnel/wss.mjs'
import { connectLoopbackWs } from '../src/host/muxForward.mjs'

const GUID = '258EAFA5-E914-47DA-95CA-C5AB0DC85B11'
const here = path.dirname(fileURLToPath(import.meta.url))
const tlsDir = path.join(here, 'fixtures/tls')

function pem(name) {
  return fs.readFileSync(path.join(tlsDir, name), 'utf8')
}

function clientTlsOpts() {
  return createOutboundTlsOptions({
    spkiPin: spkiSha256Base64FromPem(pem('origin.crt')),
    deviceCaPem: pem('ca.crt'),
    certPem: pem('device.crt'),
    keyPem: pem('device.key'),
  })
}

async function withTlsWssServer(onUpgradeSocket, fn) {
  const sockets = new Set()
  const server = https.createServer({
    key: pem('origin.key'),
    cert: pem('origin.crt'),
    ca: pem('ca.crt'),
    requestCert: true,
    rejectUnauthorized: true,
    minVersion: 'TLSv1.3',
    maxVersion: 'TLSv1.3',
  })
  server.on('upgrade', (req, socket, head) => {
    sockets.add(socket)
    socket.on('close', () => sockets.delete(socket))
    socket.on('error', () => {})
    onUpgradeSocket(req, socket, head)
  })
  const port = await new Promise((resolve) => {
    server.listen(0, '127.0.0.1', () => resolve(server.address().port))
  })
  try {
    return await fn(port)
  } finally {
    for (const s of sockets) {
      try { s.destroy() } catch { /* */ }
    }
    await new Promise((resolve) => server.close(() => resolve()))
  }
}

function acceptUpgrade(req, socket) {
  const key = req.headers['sec-websocket-key']
  const accept = createHash('sha1').update(`${key}${GUID}`).digest('base64')
  socket.write(
    'HTTP/1.1 101 Switching Protocols\r\n'
    + 'Upgrade: websocket\r\n'
    + 'Connection: Upgrade\r\n'
    + `Sec-WebSocket-Accept: ${accept}\r\n\r\n`,
  )
}

test('decodeWsFrames enforces maxFrameBytes immediately on header (7-bit, 16-bit, 64-bit)', () => {
  // 7-bit length > limit
  const smallFrame = encodeWsFrame(2, Buffer.alloc(65), { masked: false, fin: true })
  assert.throws(
    () => decodeWsFrames(smallFrame, { maxFrameBytes: 64 }),
    (err) => err instanceof WssClientError && err.code === 'WS_FRAME_TOO_LARGE',
  )

  // 16-bit extended length header ONLY (body not even buffered yet)
  const hdr16 = Buffer.alloc(4)
  hdr16[0] = 0x82
  hdr16[1] = 126
  hdr16.writeUInt16BE(2048, 2)
  assert.throws(
    () => decodeWsFrames(hdr16, { maxFrameBytes: 1024 }),
    (err) => err instanceof WssClientError && err.code === 'WS_FRAME_TOO_LARGE',
  )

  // 64-bit extended length header exceeding default 16 MiB cap (header only)
  const hdr64 = Buffer.alloc(10)
  hdr64[0] = 0x82
  hdr64[1] = 127
  hdr64.writeBigUInt64BE(BigInt(16 * 1024 * 1024 + 1), 2)
  assert.throws(
    () => decodeWsFrames(hdr64),
    (err) => err instanceof WssClientError && err.code === 'WS_FRAME_TOO_LARGE',
  )
})

test('WssSocket reassembles fragmented text/binary messages with interleaved ping and pong', async () => {
  const pongsReceived = []
  await withTlsWssServer((req, socket) => {
    acceptUpgrade(req, socket)
    let buf = Buffer.alloc(0)
    socket.on('data', (chunk) => {
      buf = Buffer.concat([buf, chunk])
      const decoded = decodeWsFrames(buf)
      buf = Buffer.from(decoded.rest)
      for (const f of decoded.frames) {
        if (f.opcode === 10) pongsReceived.push(f.payload.toString('utf8'))
      }
    })

    // Fragmented UTF-8 text message (3 chunks + interleaved ping & unsolicited pong)
    const msg1 = Buffer.from('你好，RFC6455分片重组🎉完成！', 'utf8')
    const p1 = msg1.subarray(0, 7) // intentionally split inside multi-byte UTF-8
    const p2 = msg1.subarray(7, 19)
    const p3 = msg1.subarray(19)
    socket.write(encodeWsFrame(1, p1, { masked: false, fin: false }))
    socket.write(encodeWsFrame(9, Buffer.from('hb-1'), { masked: false, fin: true }))
    socket.write(encodeWsFrame(0, p2, { masked: false, fin: false }))
    socket.write(encodeWsFrame(10, Buffer.from('unsolicited-pong'), { masked: false, fin: true }))
    socket.write(encodeWsFrame(0, p3, { masked: false, fin: true }))

    // Fragmented binary message with a 0-byte middle continuation frame, split across TCP writes
    const binA = Buffer.from([1, 2, 3, 4])
    const binB = Buffer.from([5, 6, 7, 8])
    const binStream = Buffer.concat([
      encodeWsFrame(2, binA, { masked: false, fin: false }),
      encodeWsFrame(0, Buffer.alloc(0), { masked: false, fin: false }),
      encodeWsFrame(0, binB, { masked: false, fin: true }),
    ])
    socket.write(binStream.subarray(0, 5))
    setTimeout(() => {
      if (!socket.destroyed) socket.write(binStream.subarray(5))
    }, 15)
  }, async (port) => {
    const ws = await connectWss({
      url: `wss://127.0.0.1:${port}/ws`,
      tls: clientTlsOpts(),
    })
    const messages = []
    ws.on('message', (data, isBinary) => {
      messages.push({ data: Buffer.from(data), isBinary })
    })
    const deadline = Date.now() + 2_000
    while ((messages.length < 2 || pongsReceived.length < 1) && Date.now() < deadline) {
      await new Promise((r) => setTimeout(r, 15))
    }
    assert.equal(messages.length, 2)
    assert.equal(messages[0].isBinary, false)
    assert.equal(messages[0].data.toString('utf8'), '你好，RFC6455分片重组🎉完成！')
    assert.equal(messages[1].isBinary, true)
    assert.deepEqual(messages[1].data, Buffer.from([1, 2, 3, 4, 5, 6, 7, 8]))
    assert.deepEqual(pongsReceived, ['hb-1'])
    ws.close(1000, 'done')
  })
})

test('WssSocket rejects orphan continuation frame (opcode=0) with 1002 protocol error', async () => {
  const peerCloses = []
  await withTlsWssServer((req, socket) => {
    acceptUpgrade(req, socket)
    let buf = Buffer.alloc(0)
    socket.on('data', (chunk) => {
      buf = Buffer.concat([buf, chunk])
      const decoded = decodeWsFrames(buf)
      buf = Buffer.from(decoded.rest)
      for (const f of decoded.frames) {
        if (f.opcode === 8) {
          peerCloses.push({
            code: f.payload.readUInt16BE(0),
            reason: f.payload.subarray(2).toString('utf8'),
          })
          socket.end()
        }
      }
    })
    socket.write(encodeWsFrame(0, Buffer.from('orphan'), { masked: false, fin: true }))
  }, async (port) => {
    const ws = await connectWss({
      url: `wss://127.0.0.1:${port}/ws`,
      tls: clientTlsOpts(),
    })
    const messages = []
    const closes = []
    const errors = []
    ws.on('message', (d) => messages.push(d))
    ws.on('error', (e) => errors.push(e))
    ws.on('close', (code, reason) => closes.push({ code, reason: reason.toString('utf8') }))

    const deadline = Date.now() + 2_000
    while ((closes.length === 0 || peerCloses.length === 0) && Date.now() < deadline) {
      await new Promise((r) => setTimeout(r, 15))
    }
    await new Promise((r) => setTimeout(r, 30))

    assert.equal(messages.length, 0)
    assert.equal(errors.length, 1)
    assert.equal(errors[0].code, 'WS_PROTOCOL_ERROR')
    assert.equal(closes.length, 1)
    assert.equal(closes[0].code, 1002)
    assert.equal(peerCloses.length, 1)
    assert.equal(peerCloses[0].code, 1002)
  })
})

test('WssSocket rejects interleaved new data frame and fragmented/oversized control frames with 1002', async () => {
  const badSequences = [
    {
      name: 'interleaved_data_frame',
      frames: [
        encodeWsFrame(1, Buffer.from('part1'), { masked: false, fin: false }),
        encodeWsFrame(1, Buffer.from('not-cont'), { masked: false, fin: true }),
      ],
    },
    {
      name: 'fragmented_ping',
      frames: [
        encodeWsFrame(9, Buffer.from('p'), { masked: false, fin: false }),
      ],
    },
    {
      name: 'oversized_ping',
      frames: [
        encodeWsFrame(9, Buffer.alloc(126, 0x70), { masked: false, fin: true }),
      ],
    },
  ]

  for (const seq of badSequences) {
    await withTlsWssServer((req, socket) => {
      acceptUpgrade(req, socket)
      for (const frame of seq.frames) socket.write(frame)
    }, async (port) => {
      const ws = await connectWss({
        url: `wss://127.0.0.1:${port}/ws`,
        tls: clientTlsOpts(),
      })
      const messages = []
      const closes = []
      ws.on('message', (d) => messages.push(d))
      ws.on('close', (code) => closes.push(code))

      const deadline = Date.now() + 2_000
      while (closes.length === 0 && Date.now() < deadline) {
        await new Promise((r) => setTimeout(r, 15))
      }
      assert.equal(messages.length, 0, seq.name)
      assert.deepEqual(closes, [1002], seq.name)
    })
  }
})

test('WssSocket rejects fragmented message exceeding cumulative maxFrameBytes with 1009', async () => {
  await withTlsWssServer((req, socket) => {
    acceptUpgrade(req, socket)
    socket.write(encodeWsFrame(2, Buffer.alloc(600, 1), { masked: false, fin: false }))
    socket.write(encodeWsFrame(0, Buffer.alloc(600, 2), { masked: false, fin: true }))
  }, async (port) => {
    const ws = await connectWss({
      url: `wss://127.0.0.1:${port}/ws`,
      tls: clientTlsOpts(),
      maxFrameBytes: 1024,
    })
    const messages = []
    const closes = []
    ws.on('message', (d) => messages.push(d))
    ws.on('close', (code) => closes.push(code))

    const deadline = Date.now() + 2_000
    while (closes.length === 0 && Date.now() < deadline) {
      await new Promise((r) => setTimeout(r, 15))
    }
    assert.equal(messages.length, 0)
    assert.deepEqual(closes, [1009])
  })
})

test('WssSocket.close(code, reason) flushes Close frame over TLS before teardown and emits close once', async () => {
  let serverClose = null
  await withTlsWssServer((req, socket, head) => {
    attachWssUpgrade(req, socket, head, {
      onOpen(conn) {
        conn.on('close', (code, reasonBuf) => {
          serverClose = { code, reason: reasonBuf.toString('utf8') }
        })
      },
    })
  }, async (port) => {
    const ws = await connectWss({
      url: `wss://127.0.0.1:${port}/ws`,
      tls: clientTlsOpts(),
    })
    const clientCloses = []
    ws.on('close', (code, reasonBuf) => {
      clientCloses.push({ code, reason: reasonBuf.toString('utf8') })
    })

    ws.close(4001, 'graceful_shutdown')

    const deadline = Date.now() + 2_000
    while (!serverClose && Date.now() < deadline) {
      await new Promise((r) => setTimeout(r, 15))
    }
    await new Promise((r) => setTimeout(r, 40))

    assert.deepEqual(serverClose, { code: 4001, reason: 'graceful_shutdown' })
    assert.equal(clientCloses.length, 1)
    assert.deepEqual(clientCloses[0], { code: 4001, reason: 'graceful_shutdown' })
  })
})

test('WssSocket.close() fallback timer destroys half-open stalled socket after grace without duplicate close', async (t) => {
  const receivedFrames = []
  let received
  const closeWritten = new Promise((resolve) => { received = resolve })
  let serverSock = null
  const server = net.createServer({ allowHalfOpen: true }, (sock) => {
    serverSock = sock
    let buf = Buffer.alloc(0)
    sock.on('data', (chunk) => {
      buf = Buffer.concat([buf, chunk])
      const decoded = decodeWsFrames(buf)
      buf = Buffer.from(decoded.rest)
      receivedFrames.push(...decoded.frames)
      if (receivedFrames.some((f) => f.opcode === 8)) received()
    })
    // Deliberately never end/destroy serverSock to simulate a stalled peer
  })
  const port = await new Promise((resolve) => {
    server.listen(0, '127.0.0.1', () => resolve(server.address().port))
  })
  try {
    const clientSock = await new Promise((resolve, reject) => {
      const s = net.connect({ host: '127.0.0.1', port, allowHalfOpen: true }, () => resolve(s))
      s.once('error', reject)
    })
    const ws = new WssSocket(clientSock, Buffer.alloc(0), { closeDestroyGraceMs: 80 })
    const clientCloses = []
    ws.on('close', (code, reasonBuf) => {
      clientCloses.push({ code, reason: reasonBuf.toString('utf8') })
    })

    const realTimer = setTimeout
    const clearRealTimer = clearTimeout
    t.mock.timers.enable({ apis: ['setTimeout'] })
    ws.close(1000, 'stalled_peer')
    assert.equal(clientSock.destroyed, false)
    let deadline
    try {
      await Promise.race([
        closeWritten,
        new Promise((_, reject) => {
          deadline = realTimer(() => reject(new Error('peer did not receive the Close frame')), 1_000)
        }),
      ])
    } finally {
      clearRealTimer(deadline)
    }
    t.mock.timers.tick(79)
    assert.equal(clientSock.destroyed, false, 'must keep the socket open during grace')
    t.mock.timers.tick(1)
    assert.equal(clientSock.destroyed, true)
    t.mock.timers.reset()
    assert.deepEqual(clientCloses, [{ code: 1000, reason: 'stalled_peer' }])
    const closeFrame = receivedFrames.find((f) => f.opcode === 8)
    assert.ok(closeFrame, 'stalled peer still received Close frame before fallback destroy')
    assert.equal(closeFrame.payload.readUInt16BE(0), 1000)
    assert.equal(closeFrame.payload.subarray(2).toString('utf8'), 'stalled_peer')
  } finally {
    try { serverSock?.destroy() } catch { /* */ }
    await new Promise((resolve) => server.close(() => resolve()))
  }
})

test('LoopbackWs reassembles fragmented frames + interleaved ping/pong and rejects orphan continuation', async () => {
  const pongs = []
  const serverCloses = []
  let mode = 'frag'
  let activeSocket = null

  const server = http.createServer()
  server.on('upgrade', (req, socket) => {
    activeSocket = socket
    acceptUpgrade(req, socket)
    let buf = Buffer.alloc(0)
    socket.on('data', (chunk) => {
      buf = Buffer.concat([buf, chunk])
      const decoded = decodeWsFrames(buf)
      buf = Buffer.from(decoded.rest)
      for (const f of decoded.frames) {
        if (f.opcode === 10) pongs.push(f.payload.toString('utf8'))
        if (f.opcode === 8) {
          serverCloses.push({
            code: f.payload.length >= 2 ? f.payload.readUInt16BE(0) : 1005,
            reason: f.payload.length >= 2 ? f.payload.subarray(2).toString('utf8') : '',
          })
          socket.end()
        }
      }
    })
    if (mode === 'frag') {
      socket.write(encodeWsFrame(1, Buffer.from('hello-'), { masked: false, fin: false }))
      socket.write(encodeWsFrame(9, Buffer.from('loop-ping'), { masked: false, fin: true }))
      socket.write(encodeWsFrame(0, Buffer.from('loopback'), { masked: false, fin: true }))
    } else if (mode === 'orphan') {
      socket.write(encodeWsFrame(0, Buffer.from('bad'), { masked: false, fin: true }))
    } else if (mode === 'oversize') {
      socket.write(encodeWsFrame(2, Buffer.alloc(600, 1), { masked: false, fin: false }))
      socket.write(encodeWsFrame(0, Buffer.alloc(600, 2), { masked: false, fin: true }))
    }
  })

  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
  const port = server.address().port

  try {
    // 1. Valid fragmented message + interleaved ping + graceful close delivering code 1009
    const ws1 = connectLoopbackWs({ port, path: '/ws', localBridgeToken: 'tok' })
    const msgs1 = []
    ws1.on('message', (d, isBinary) => msgs1.push({ text: Buffer.from(d).toString('utf8'), isBinary }))
    const deadline1 = Date.now() + 2_000
    while ((msgs1.length === 0 || pongs.length === 0) && Date.now() < deadline1) {
      await new Promise((r) => setTimeout(r, 15))
    }
    assert.deepEqual(msgs1, [{ text: 'hello-loopback', isBinary: false }])
    assert.deepEqual(pongs, ['loop-ping'])

    ws1.close(1009, 'message_too_large')
    const closeDeadline1 = Date.now() + 2_000
    while (serverCloses.length === 0 && Date.now() < closeDeadline1) {
      await new Promise((r) => setTimeout(r, 15))
    }
    assert.deepEqual(serverCloses[0], { code: 1009, reason: 'message_too_large' })

    // 2. Orphan continuation rejected with 1002
    mode = 'orphan'
    serverCloses.length = 0
    const ws2 = connectLoopbackWs({ port, path: '/ws', localBridgeToken: 'tok' })
    const msgs2 = []
    const closes2 = []
    ws2.on('message', (d) => msgs2.push(d))
    ws2.on('close', (code) => closes2.push(code))
    const deadline2 = Date.now() + 2_000
    while ((closes2.length === 0 || serverCloses.length === 0) && Date.now() < deadline2) {
      await new Promise((r) => setTimeout(r, 15))
    }
    assert.equal(msgs2.length, 0)
    assert.deepEqual(closes2, [1002])
    assert.equal(serverCloses[0].code, 1002)

    // 3. Cumulative fragmented size exceeding maxFrameBytes rejected with 1009
    mode = 'oversize'
    serverCloses.length = 0
    const ws3 = connectLoopbackWs({ port, path: '/ws', localBridgeToken: 'tok', maxFrameBytes: 1024 })
    const msgs3 = []
    const closes3 = []
    ws3.on('message', (d) => msgs3.push(d))
    ws3.on('close', (code) => closes3.push(code))
    const deadline3 = Date.now() + 2_000
    while ((closes3.length === 0 || serverCloses.length === 0) && Date.now() < deadline3) {
      await new Promise((r) => setTimeout(r, 15))
    }
    assert.equal(msgs3.length, 0)
    assert.deepEqual(closes3, [1009])
    assert.equal(serverCloses[0].code, 1009)
  } finally {
    try { activeSocket?.destroy() } catch { /* */ }
    await new Promise((resolve) => server.close(() => resolve()))
  }
})
