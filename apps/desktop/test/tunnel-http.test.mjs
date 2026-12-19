import assert from 'node:assert/strict'
import test from 'node:test'

import {
  FLAG_FIN,
  FLAG_MORE,
  MAX_FRAME_PAYLOAD,
  MAX_HTTP_BODY,
  MAX_STREAMS_PER_TUNNEL,
  MAX_WS_CHUNK_RAW_BYTES,
  MuxType,
  createMuxLoopbackPair,
  decodeFrames,
  encodeFrame,
  encodeJsonFrame,
  parseJsonPayload,
} from '../src/tunnel/mux.mjs'
import { attachMuxHttpServer, notImplementedHandler } from '../src/tunnel/muxHttpServer.mjs'

function drain(ms = 15) {
  return new Promise((r) => setTimeout(r, ms))
}

function collect(transport) {
  const frames = []
  transport.on('message', (raw) => {
    const decoded = decodeFrames(raw)
    frames.push(...decoded.frames)
  })
  return frames
}

test('OPEN_HTTP empty body still emits START + DATA FIN + END and 200', async () => {
  const pair = createMuxLoopbackPair()
  const seen = collect(pair.master)
  attachMuxHttpServer({
    transport: pair.desktop,
    handler: async (req) => {
      assert.equal(req.method, 'GET')
      assert.equal(req.path, '/healthz')
      assert.equal(req.body.length, 0)
      return {
        status: 200,
        headers: [{ k: 'content-type', v: 'text/plain' }],
        body: 'ok',
      }
    },
  })
  pair.master.send(encodeJsonFrame(MuxType.OPEN_HTTP, 1, {
    method: 'GET',
    path: '/healthz',
    headers: {},
    deadlineMs: Date.now() + 2_000,
  }))
  pair.master.send(encodeFrame(MuxType.HTTP_DATA, FLAG_FIN, 1, Buffer.alloc(0)))
  await drain(40)
  const types = seen.map((f) => f.type)
  assert.deepEqual(types, [MuxType.HTTP_RESPONSE_START, MuxType.HTTP_DATA, MuxType.HTTP_END])
  const start = JSON.parse(seen[0].payload.toString('utf8'))
  assert.equal(start.status, 200)
  assert.equal(seen[1].flags & FLAG_FIN, FLAG_FIN)
  assert.equal(seen[1].payload.toString('utf8'), 'ok')
})

test('HTTP_RESPONSE_START is required before DATA (server emits START first)', async () => {
  const pair = createMuxLoopbackPair()
  const seen = collect(pair.master)
  attachMuxHttpServer({
    transport: pair.desktop,
    handler: async () => ({ status: 204, headers: [], body: Buffer.alloc(0) }),
  })
  pair.master.send(encodeJsonFrame(MuxType.OPEN_HTTP, 1, {
    method: 'GET', path: '/', headers: {}, deadlineMs: Date.now() + 2_000,
  }))
  pair.master.send(encodeFrame(MuxType.HTTP_DATA, FLAG_FIN, 1, Buffer.alloc(0)))
  await drain(40)
  assert.equal(seen[0].type, MuxType.HTTP_RESPONSE_START)
  assert.equal(seen[1].type, MuxType.HTTP_DATA)
  assert.equal(seen[1].payload.length, 0)
  assert.equal(seen[1].flags & FLAG_FIN, FLAG_FIN)
})

test('handler throw yields 502 START + END', async () => {
  const pair = createMuxLoopbackPair()
  const seen = collect(pair.master)
  attachMuxHttpServer({
    transport: pair.desktop,
    handler: async () => { throw new Error('boom') },
  })
  pair.master.send(encodeJsonFrame(MuxType.OPEN_HTTP, 1, {
    method: 'GET', path: '/', headers: {}, deadlineMs: Date.now() + 2_000,
  }))
  pair.master.send(encodeFrame(MuxType.HTTP_DATA, FLAG_FIN, 1, Buffer.alloc(0)))
  await drain(40)
  const start = JSON.parse(seen[0].payload.toString('utf8'))
  assert.equal(start.status, 502)
  assert.equal(seen.at(-1).type, MuxType.HTTP_END)
})

test('notImplementedHandler returns 501 JSON', async () => {
  const pair = createMuxLoopbackPair()
  const seen = collect(pair.master)
  attachMuxHttpServer({ transport: pair.desktop, handler: notImplementedHandler })
  pair.master.send(encodeJsonFrame(MuxType.OPEN_HTTP, 1, {
    method: 'GET', path: '/api/file', headers: {}, deadlineMs: Date.now() + 2_000,
  }))
  pair.master.send(encodeFrame(MuxType.HTTP_DATA, FLAG_FIN, 1, Buffer.alloc(0)))
  await drain(40)
  const start = JSON.parse(seen[0].payload.toString('utf8'))
  assert.equal(start.status, 501)
  assert.match(seen[1].payload.toString('utf8'), /NOT_IMPLEMENTED/)
})

test('33rd concurrent stream is RESET STREAM_LIMIT and does not fail-close', async () => {
  const pair = createMuxLoopbackPair()
  const seen = collect(pair.master)
  let fail = false
  const server = attachMuxHttpServer({
    transport: pair.desktop,
    handler: () => new Promise(() => {}),
    onFailClosed: () => { fail = true },
  })
  for (let i = 0; i < MAX_STREAMS_PER_TUNNEL + 1; i++) {
    const id = i * 2 + 1
    pair.master.send(encodeJsonFrame(MuxType.OPEN_HTTP, id, {
      method: 'GET', path: '/', headers: {}, deadlineMs: Date.now() + 30_000,
    }))
  }
  await drain(40)
  assert.equal(server.size, MAX_STREAMS_PER_TUNNEL)
  const reset = seen.find((f) => f.type === MuxType.RESET_STREAM)
  assert.ok(reset)
  const obj = JSON.parse(reset.payload.toString('utf8'))
  assert.equal(obj.code, 'STREAM_LIMIT')
  assert.equal(fail, false)
  server.close()
})

test('even streamId OPEN_HTTP is RESET PROTOCOL', async () => {
  const pair = createMuxLoopbackPair()
  const seen = collect(pair.master)
  attachMuxHttpServer({
    transport: pair.desktop,
    handler: async () => ({ status: 200, headers: [], body: '' }),
  })
  pair.master.send(encodeJsonFrame(MuxType.OPEN_HTTP, 2, {
    method: 'GET', path: '/', headers: {}, deadlineMs: Date.now() + 2_000,
  }))
  await drain(20)
  const reset = seen.find((f) => f.type === MuxType.RESET_STREAM)
  assert.ok(reset)
  assert.equal(JSON.parse(reset.payload.toString('utf8')).code, 'PROTOCOL')
})

test('oversized HTTP response body emits RESET_STREAM without prior HTTP_RESPONSE_START', async () => {
  const pair = createMuxLoopbackPair()
  const seen = collect(pair.master)
  let failClosed = false
  const server = attachMuxHttpServer({
    transport: pair.desktop,
    handler: async () => ({
      status: 200,
      headers: [{ k: 'content-type', v: 'application/octet-stream' }],
      body: Buffer.alloc(MAX_HTTP_BODY + 1, 0x41),
    }),
    onFailClosed: () => { failClosed = true },
  })
  pair.master.send(encodeJsonFrame(MuxType.OPEN_HTTP, 1, {
    method: 'GET', path: '/big', headers: {}, deadlineMs: Date.now() + 2_000,
  }))
  pair.master.send(encodeFrame(MuxType.HTTP_DATA, FLAG_FIN, 1, Buffer.alloc(0)))
  await drain(40)
  assert.equal(failClosed, false)
  assert.equal(server.closed, false)
  assert.equal(server.size, 0)
  assert.equal(seen.some((f) => f.type === MuxType.HTTP_RESPONSE_START), false)
  assert.equal(seen.length, 1)
  assert.equal(seen[0].type, MuxType.RESET_STREAM)
  assert.equal(JSON.parse(seen[0].payload.toString('utf8')).code, 'BODY_TOO_LARGE')
})

test('full 65536B HTTP response body succeeds cleanly', async () => {
  const pair = createMuxLoopbackPair()
  const seen = collect(pair.master)
  const exactBody = Buffer.alloc(MAX_HTTP_BODY, 0x7a)
  attachMuxHttpServer({
    transport: pair.desktop,
    handler: async () => ({ status: 200, headers: [], body: exactBody }),
  })
  pair.master.send(encodeJsonFrame(MuxType.OPEN_HTTP, 1, {
    method: 'GET', path: '/exact', headers: {}, deadlineMs: Date.now() + 2_000,
  }))
  pair.master.send(encodeFrame(MuxType.HTTP_DATA, FLAG_FIN, 1, Buffer.alloc(0)))
  await drain(40)
  assert.deepEqual(seen.map((f) => f.type), [MuxType.HTTP_RESPONSE_START, MuxType.HTTP_DATA, MuxType.HTTP_END])
  assert.equal(seen[1].payload.length, MAX_HTTP_BODY)
  assert.deepEqual(seen[1].payload, exactBody)
})

test('bidirectional >49KB (120KiB) WS_DATA chunking and reassembly over muxHttpServer', async () => {
  const pair = createMuxLoopbackPair()
  const seen = collect(pair.master)
  const delivered = []
  let activeSession = null

  attachMuxHttpServer({
    transport: pair.desktop,
    handler: async () => ({ status: 200, headers: [], body: '' }),
    onOpenWs({ session }) {
      activeSession = session
      return {
        onMuxData(obj) {
          delivered.push({
            opcode: obj.opcode,
            raw: Buffer.from(obj.raw),
            data: obj.data,
          })
          // Echo the full 120KiB message back through session.sendData
          session.sendData(obj.opcode, obj.raw)
        },
      }
    },
  })

  pair.master.send(encodeJsonFrame(MuxType.OPEN_WS, 9, { path: '/ws' }))
  await drain(20)
  assert.ok(activeSession)

  // Small single-frame message stays flags=0
  pair.master.send(encodeJsonFrame(MuxType.WS_DATA, 9, { opcode: 1, data: Buffer.from('hi').toString('base64') }, 0))
  await drain(20)
  assert.equal(delivered.length, 1)
  assert.equal(delivered[0].raw.toString('utf8'), 'hi')
  assert.equal(seen.length, 1)
  assert.equal(seen[0].flags, 0)
  assert.deepEqual(parseJsonPayload(seen[0].payload), { opcode: 1, data: 'aGk=' })

  // Large 120KiB+ UTF-8 message split across FLAG_MORE chunks
  seen.length = 0
  const bigText = '从简桌面隧道🚀-'.repeat(7_500)
  const bigBuf = Buffer.from(bigText, 'utf8')
  assert.ok(bigBuf.length > 120 * 1024)
  for (let off = 0; off < bigBuf.length; off += MAX_WS_CHUNK_RAW_BYTES) {
    const end = Math.min(off + MAX_WS_CHUNK_RAW_BYTES, bigBuf.length)
    const more = end < bigBuf.length
    pair.master.send(encodeJsonFrame(
      MuxType.WS_DATA,
      9,
      { opcode: 1, data: bigBuf.subarray(off, end).toString('base64') },
      more ? FLAG_MORE : 0,
    ))
  }
  await drain(40)

  assert.equal(delivered.length, 2)
  assert.equal(delivered[1].opcode, 1)
  assert.equal(delivered[1].raw.toString('utf8'), bigText)
  assert.equal(Buffer.from(delivered[1].data, 'base64').toString('utf8'), bigText)

  // Verify desktop echoed back chunked WS_DATA frames all within MAX_FRAME_PAYLOAD
  assert.ok(seen.length >= 3, `expected >=3 echoed frames, got ${seen.length}`)
  const echoedChunks = []
  for (let i = 0; i < seen.length; i++) {
    assert.equal(seen[i].type, MuxType.WS_DATA)
    assert.ok(seen[i].payload.length <= MAX_FRAME_PAYLOAD)
    assert.equal(seen[i].flags, i < seen.length - 1 ? FLAG_MORE : 0)
    const obj = parseJsonPayload(seen[i].payload)
    assert.equal(obj.opcode, 1)
    echoedChunks.push(Buffer.from(obj.data, 'base64'))
  }
  assert.equal(Buffer.concat(echoedChunks).toString('utf8'), bigText)
})

test('oversized inbound chunked WS_DATA resets only that stream and clears assembly state', async () => {
  const pair = createMuxLoopbackPair()
  const seen = collect(pair.master)
  const closedEvents = []
  const delivered = []
  let failClosed = false

  const server = attachMuxHttpServer({
    transport: pair.desktop,
    handler: async () => ({ status: 200, headers: [], body: 'ok' }),
    maxWsMessageBytes: 1024,
    onFailClosed: () => { failClosed = true },
    onOpenWs() {
      return {
        onMuxData(obj) { delivered.push(obj) },
        onMuxClose(obj) { closedEvents.push(obj) },
      }
    },
  })

  pair.master.send(encodeJsonFrame(MuxType.OPEN_WS, 1, { path: '/ws' }))
  await drain(20)
  pair.master.send(encodeJsonFrame(MuxType.WS_DATA, 1, { opcode: 2, data: Buffer.alloc(600, 1).toString('base64') }, FLAG_MORE))
  pair.master.send(encodeJsonFrame(MuxType.WS_DATA, 1, { opcode: 2, data: Buffer.alloc(600, 2).toString('base64') }, 0))
  await drain(30)

  assert.equal(failClosed, false)
  assert.equal(server.closed, false)
  assert.equal(server.size, 0)
  assert.equal(delivered.length, 0)
  assert.deepEqual(closedEvents, [{ code: 1009, reason: 'message_too_large' }])
  assert.equal(seen.length, 1)
  assert.equal(seen[0].type, MuxType.RESET_STREAM)
  assert.equal(parseJsonPayload(seen[0].payload).code, 'BODY_TOO_LARGE')

  // Subsequent stream still works cleanly
  pair.master.send(encodeJsonFrame(MuxType.OPEN_HTTP, 3, {
    method: 'GET', path: '/healthz', headers: {}, deadlineMs: Date.now() + 2_000,
  }))
  pair.master.send(encodeFrame(MuxType.HTTP_DATA, FLAG_FIN, 3, Buffer.alloc(0)))
  await drain(30)
  assert.ok(seen.some((f) => f.streamId === 3 && f.type === MuxType.HTTP_END))
})
