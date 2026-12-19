import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import http from 'node:http'
import test from 'node:test'
import { setImmediate as tick } from 'node:timers/promises'
import { bindPilotRecorder } from '../src/pilot/voice-recorder.mjs'
import { createPilotVoice } from '../src/pilot/voice.mjs'
import { decodeWsFrames, encodeWsFrame } from '../src/tunnel/wss.mjs'

const mimeType = 'audio/webm;codecs=opus'
const credentials = { origin: 'https://voice.example.com', accessToken: 'fixture.proof' }
const chunk = n => new Uint8Array([n]).buffer
const START = { type: 'start', mimeType }

function deferred() {
  let resolve, reject
  const promise = new Promise((ok, fail) => { resolve = ok; reject = fail })
  return { promise, resolve, reject }
}

function fixture(t, options = {}) {
  const commands = [], sockets = [], events = []
  class Socket {
    sent = []
    constructor(url, protocols) {
      this.url = url
      this.protocols = protocols
      sockets.push(this)
      queueMicrotask(() => this.onopen())
    }
    send(data) { this.sent.push(typeof data === 'string' ? JSON.parse(data) : data) }
    reply(msg) { this.onmessage({ data: JSON.stringify(msg) }) }
    close() { this.closed = true; this.onclose() }
  }
  const voice = createPilotVoice({
    getAuth: async () => credentials,
    recorder: (...args) => commands.push(args),
    onFinal: value => events.push(['final', value]),
    onPartial: value => events.push(['partial', value]),
    onLevel: value => events.push(['level', value]),
    onProcessing: () => events.push(['processing']),
    onError: message => events.push(['error', message]),
    WebSocketImpl: Socket,
    ...options,
  })
  t.after(() => voice.dispose())
  return { commands, sockets, events, voice, audio: (event, runId = 1) => voice.audio({ runId, ...event }) }
}

test('Pilot captures the first syllable while authorizing, then drains the last chunk before stop over a real WS', { timeout: 5000 }, async t => {
  const server = http.createServer()
  let peer, path, protocols
  const received = []
  const reply = frame => peer.write(encodeWsFrame(1, JSON.stringify(frame), { masked: false }))
  server.on('upgrade', (req, socket) => {
    peer = socket
    path = req.url
    protocols = req.headers['sec-websocket-protocol'].split(',').map(s => s.trim())
    const accept = createHash('sha1')
      .update(req.headers['sec-websocket-key'] + '258EAFA5-E914-47DA-95CA-C5AB0DC85B11').digest('base64')
    socket.write('HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\n'
      + 'Sec-WebSocket-Protocol: bearer\r\nSec-WebSocket-Accept: ' + accept + '\r\n\r\n')
    let rest = Buffer.alloc(0)
    socket.on('data', data => {
      const decoded = decodeWsFrames(Buffer.concat([rest, data]))
      rest = decoded.rest
      for (const { opcode, payload } of decoded.frames) {
        if (opcode === 2) received.push([...payload])
        if (opcode !== 1) continue
        const msg = JSON.parse(payload.toString())
        received.push(msg)
        if (msg.type === 'start') reply({ type: 'ready' })
        if (msg.type === 'stop') reply({ type: 'polish_start', rawText: ' 打开设置 ' })
      }
    })
  })
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
  t.after(() => { peer?.destroy(); server.close() })
  const result = deferred()
  const { voice, commands, audio } = fixture(t, {
    getAuth: async () => ({ ...credentials, origin: 'http://127.0.0.1:' + server.address().port }),
    // The desktop runtime is Node 22+; the legacy workspace test runner uses Node 20.
    WebSocketImpl: globalThis.WebSocket ?? (await import('undici')).WebSocket,
    onFinal: result.resolve, onError: result.reject,
  })
  const started = voice.start()
  audio(START)
  audio({ type: 'chunk', data: chunk(5) })
  voice.stop()
  audio({ type: 'chunk', data: chunk(7) })
  audio({ type: 'stopped' })
  await started
  assert.equal(await result.promise, '打开设置')
  assert.equal(path, '/ws/voice-transcribe')
  assert.deepEqual(protocols, ['bearer', credentials.accessToken])
  assert.deepEqual(received, [{ ...START, context: [], keyterms: [] }, [5], [7], { type: 'stop' }])
  assert.deepEqual(commands, [['start', 1], ['stop', 1], ['cancel', 1]])
})

test('Pilot partials are previews only, correction supersedes old audio and ASR, final callback runs once', async t => {
  const { voice, sockets, events, audio } = fixture(t)
  await voice.start()
  audio(START)
  await tick()
  const first = sockets[0]
  assert.equal(first.url, 'wss://voice.example.com/ws/voice-transcribe')
  first.reply({ type: 'ready' })
  first.reply({ type: 'transcript', text: '先点', isFinal: true, finalText: '先点' })
  first.reply({ type: 'transcript', text: '设置' })
  first.reply({ type: 'polish_start', rawText: '提前完成' })
  assert.deepEqual(events, [['partial', '先点'], ['partial', '先点 设置']])
  await voice.start()
  assert.equal(first.closed, true)
  first.reply({ type: 'polish', text: '旧命令' })
  audio({ type: 'error' })
  audio(START, 2)
  await tick()
  const second = sockets[1]
  second.reply({ type: 'ready' })
  audio({ type: 'chunk', data: chunk(42) })
  audio({ type: 'chunk', data: chunk(8) }, 2)
  voice.stop()
  voice.stop()
  audio({ type: 'stopped' }, 2)
  second.reply({ type: 'polish', text: '点击文件', rawText: '指出文件' })
  second.reply({ type: 'polish', text: '点击设置' })
  assert.deepEqual(second.sent, [{ ...START, context: [], keyterms: [] }, chunk(8), { type: 'stop' }])
  assert.deepEqual(events.filter(([k]) => k === 'final'), [['final', '指出文件']])
  assert.equal(events.filter(([k]) => k === 'processing').length, 1)
})

test('Pilot only auto-ends sustained speech after a quiet pause, and does not lose its last audio frame', async t => {
  let clock = 0
  const { voice, commands, events, sockets, audio } = fixture(t, { now: () => clock })
  await voice.start()
  audio(START)
  await tick()
  sockets[0].reply({ type: 'ready' })
  const level = value => { clock += 50; audio({ type: 'level', level: value }) }
  level(1)
  clock += 2000
  level(0)
  assert.equal(commands.length, 1)
  for (const n of [0.4, 0.5, 0.6, 0]) level(n)
  clock += 900
  level(0)
  assert.equal(commands.length, 1)
  clock += 300
  level(0)
  assert.deepEqual(commands.at(-1), ['stop', 1])
  assert.equal(events.at(-1)[0], 'processing')
  audio({ type: 'chunk', data: chunk(3) })
  audio({ type: 'stopped' })
  assert.deepEqual(sockets[0].sent.slice(-2), [chunk(3), { type: 'stop' }])
})

test('Pilot cancels during credential refresh and never dials a stale instance or forwards service errors', async t => {
  const wait = deferred()
  const { voice, audio, events, sockets } = fixture(t, { getAuth: () => wait.promise })
  const starting = voice.start()
  audio(START)
  voice.cancel()
  wait.resolve(credentials)
  await starting
  assert.equal(sockets.length, 0)
  await voice.start()
  audio(START, 2)
  sockets[0].reply({ type: 'error', code: 'UNAUTHORIZED', message: 'do not expose' })
  assert.deepEqual(events.at(-1), ['error', '请先登录从简再使用语音'])
  voice.dispose()
  await voice.start()
  assert.equal(sockets.length, 1)
})

test('Pilot denies an untrusted plain HTTP origin, stale connection and pending audio overflow', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  let auth = { ...credentials, origin: 'http://voice.example.com' }
  const { voice, audio, events, sockets } = fixture(t, { getAuth: async () => auth })
  await voice.start()
  assert.equal(sockets.length, 0)
  assert.equal(events.at(-1)[0], 'error')
  auth = credentials
  await voice.start()
  audio(START, 2)
  t.mock.timers.tick(15_001)
  assert.equal(sockets[0].closed, true)
  assert.match(events.at(-1)[1], /超时/)
  await voice.start()
  audio(START, 3)
  audio({ type: 'chunk', data: new ArrayBuffer(1024 * 1024 + 1) }, 3)
  assert.match(events.at(-1)[1], /上传/)
})

test('Pilot renderer releases stale mic grants and drains async Blob conversions in capture order', async () => {
  const events = [], tracks = []
  const permission = deferred()
  let run, rec
  class Recorder {
    static isTypeSupported(type) { return type === mimeType }
    constructor() { rec = this }
    start(ms) { assert.equal(ms, 150); this.state = 'recording' }
    stop() {
      this.state = 'inactive'
      this.ondataavailable({ data: new Blob([chunk(2)]) })
      this.onstop()
    }
  }
  const stream = () => ({ getTracks: () => [{ stop: () => tracks.push('ended') }] })
  const unbind = bindPilotRecorder({ audio: e => events.push(e), onRecorder(cb) { run = cb } }, {
    MediaRecorder: Recorder, navigator: { mediaDevices: { getUserMedia: () => permission.promise } },
  })
  run('start', 1)
  run('cancel', 1)
  permission.resolve(stream())
  await tick()
  assert.equal(tracks.length, 1)
  assert.equal(events.length, 0)
  run('start', 2)
  await tick()
  const slow = deferred()
  rec.ondataavailable({ data: { size: 1, arrayBuffer: () => slow.promise } })
  run('stop', 2)
  assert.equal(tracks.length, 2)
  await tick()
  assert.deepEqual(events, [{ ...START, runId: 2 }])
  slow.resolve(chunk(1))
  await tick()
  assert.deepEqual(events.slice(1), [
    { type: 'chunk', data: chunk(1), runId: 2 },
    { type: 'chunk', data: chunk(2), runId: 2 },
    { type: 'stopped', runId: 2 },
  ])
  unbind()
})

const capable = { ...START, pilotLive: 'pcm16-24k-v1' }
const readyLive = { type: 'ready', format: capable.pilotLive, model: 'gpt-live-transcribe' }
const pcm = value => ({ type: 'pcm', data: new Int16Array([value]).buffer })

for (const live of [true, false]) {
  test('Pilot drains a short utterance stopped before negotiation; only sends ' + (live ? 'PCM' : 'WebM'), async t => {
    const { voice, audio, sockets, events } = fixture(t)
    await voice.start()
    audio(capable)
    await tick()
    const socket = sockets[0]
    audio(pcm(1))
    audio({ type: 'chunk', data: chunk(2) })
    voice.stop()
    audio(pcm(3))
    audio({ type: 'chunk', data: chunk(4) })
    audio({ type: 'stopped' })
    assert.deepEqual(socket.sent, [{ ...capable, context: [], keyterms: [] }])
    socket.reply(live ? readyLive : { type: 'ready', model: 'gpt-transcribe' })
    assert.deepEqual(socket.sent.slice(1), [...(live ? [pcm(1).data, pcm(3).data] : [chunk(2), chunk(4)]), { type: 'stop' }])
    socket.reply({ type: live ? 'polish_start' : 'pilot_final', text: '错', rawText: '错' })
    socket.reply({ type: live ? 'pilot_final' : 'polish_start', text: '对', rawText: '对' })
    socket.reply({ type: 'pilot_final', text: '多余' })
    assert.deepEqual(events.filter(([type]) => type === 'final'), [['final', '对']])
  })
}

test('Live ASR previews replace rather than append; pauses allow correction, and early finals cannot execute', async t => {
  let clock = 0
  const { voice, audio, sockets, commands, events } = fixture(t, { now: () => clock })
  await voice.start()
  audio(capable)
  await tick()
  const ws = sockets[0]
  ws.reply(readyLive)
  audio(pcm(1))
  audio({ type: 'chunk', data: chunk(2) })
  const level = (value, ms = 50) => { clock += ms; audio({ type: 'level', level: value }) }
  level(0.5); level(0.5); level(0.5)
  ws.reply({ type: 'transcript', text: '打开设置，然后' })
  level(0, 600)
  assert.deepEqual(commands.at(-1), ['live', 1])
  ws.reply({ type: 'pilot_final', text: '提前提交' })
  level(0.2)
  ws.reply({ type: 'transcript', text: '打开设置，然后点击帮助。' })
  level(0, 449)
  assert.deepEqual(commands.at(-1), ['live', 1])
  level(0, 1)
  assert.deepEqual(commands.at(-1), ['stop', 1])
  audio(pcm(3))
  audio({ type: 'stopped' })
  assert.deepEqual(ws.sent.slice(1), [pcm(1).data, pcm(3).data, { type: 'stop' }])
  assert.deepEqual(events.filter(([type]) => type === 'partial').at(-1), ['partial', '打开设置，然后点击帮助。'])
  assert.ok(!events.some(([type]) => type === 'final'))
  voice.cancel()
  ws.reply({ type: 'pilot_final', text: '取消之后' })
  assert.ok(!events.some(([type]) => type === 'final'))
})

test('Pilot never sends an encoded blob to a live server when the worklet supplied no frames', async t => {
  const { voice, audio, events, sockets } = fixture(t)
  await voice.start()
  audio(capable)
  await tick()
  audio({ type: 'chunk', data: chunk(1) })
  voice.stop()
  audio({ type: 'stopped' })
  sockets[0].reply(readyLive)
  assert.equal(sockets[0].sent.length, 1)
  assert.equal(events.at(-1)[0], 'error')
})

test('Continuous listening keeps only a short local pre-roll, no idle audio, and allows a mid-sentence pause', async t => {
  let clock = 0
  const { voice, audio, commands, sockets } = fixture(t, { now: () => clock })
  await voice.start()
  audio(capable)
  await tick()
  const ws = sockets[0]
  ws.reply(readyLive)
  audio({ type: 'level', level: 0 })
  for (let i = 0; i < 30; i++) audio(pcm(i))
  assert.equal(ws.sent.length, 1)
  for (let i = 0; i < 3; i++) audio({ type: 'level', level: 0.3 })
  assert.deepEqual(ws.sent.slice(1), Array.from({ length: 12 }, (_, i) => pcm(i + 18).data))
  ws.reply({ type: 'transcript', text: '打开设置' })
  clock = 550
  audio({ type: 'level', level: 0 })
  assert.deepEqual(commands.at(-1), ['live', 1])
  clock = 650
  audio({ type: 'level', level: 0 })
  assert.deepEqual(commands.at(-1), ['stop', 1])
})

test('Continuous mode negotiates standby keepalive, defers utterance timer until speech, and forwards error code', async t => {
  t.mock.timers.enable({ apis: ['setInterval', 'setTimeout'] })
  const errors = []
  let clock = 0
  const { voice, audio, sockets } = fixture(t, {
    now: () => clock,
    onError: (message, code) => errors.push([message, code]),
  })
  await voice.start({ continuous: true })
  audio(capable)
  await tick()
  const ws = sockets[0]
  assert.equal(ws.sent[0].continuous, true)
  ws.reply({ ...readyLive, maxSeconds: 10, keepaliveMs: 5000 })
  // Staying quiet for 15s (> maxSeconds=10) sends keepalive frames and does not auto-stop or error.
  t.mock.timers.tick(5000)
  t.mock.timers.tick(5000)
  t.mock.timers.tick(5000)
  assert.deepEqual(ws.sent.slice(1), [{ type: 'keepalive' }, { type: 'keepalive' }, { type: 'keepalive' }])
  assert.equal(errors.length, 0)
  // Server timeout error still forwards the exact code to onError.
  ws.reply({ type: 'error', code: 'VOICE_NO_AUDIO_TIMEOUT' })
  assert.deepEqual(errors, [['没有听清，请再说一遍', 'VOICE_NO_AUDIO_TIMEOUT']])
})
