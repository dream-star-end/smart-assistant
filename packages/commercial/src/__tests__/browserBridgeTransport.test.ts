import assert from 'node:assert/strict'
import { once } from 'node:events'
import { createServer, get } from 'node:http'
import { test, type TestContext } from 'node:test'
import { setImmediate } from 'node:timers/promises'
import {
  CONTAINER_PREVIEW_PUBLIC_WS_PATH,
  CONTAINER_PREVIEW_TICKET_PROTOCOL,
  LIVE_BROWSER_PUBLIC_WS_PATH,
  LIVE_BROWSER_TICKET_PROTOCOL,
} from '@openclaude/protocol'
import { WebSocket, WebSocketServer } from 'ws'
import { AuthoritySigner } from '../ws/authoritySigner.js'
import { createContainerPreviewBridge } from '../ws/containerPreviewBridge.js'
import { ContainerPreviewTicketStore } from '../ws/containerPreviewTickets.js'
import { createLiveBrowserBridge } from '../ws/liveBrowserBridge.js'
import { LiveBrowserTicketStore } from '../ws/liveBrowserTickets.js'

type Channel = 'preview' | 'live'
const host = '127.0.0.1'
const origin = 'https://app.example.com'
const timeout = 10_000

// Hold endpoint resolution while the real public socket accepts early input.
// Ping/pong gives us an ordered network barrier without a sleep or polling.
async function roundTrip(ws: WebSocket) {
  const pong = once(ws, 'pong')
  ws.ping()
  await pong
}

async function connect(t: TestContext, channel: Channel, onRelease?: () => void) {
  const backend = new WebSocketServer({ host, port: 0 })
  await once(backend, 'listening')
  const address = backend.address()
  assert.ok(typeof address === 'object' && address)
  const endpoint = { host, port: address.port, containerId: 78 }
  let release!: () => void
  const held = new Promise<void>(resolve => { release = resolve })
  let pins = 0
  let releases = 0
  let upstream: WebSocket | undefined
  const deps = {
    signer: AuthoritySigner.createEphemeral(),
    allowedOrigin: origin,
    async resolveContainerEndpoint() {
      await held
      return endpoint
    },
    pinLocalGeneration() {
      pins++
      return () => { releases++; onRelease?.() }
    },
    createContainerSocket() {
      upstream = new WebSocket(`ws://${host}:${endpoint.port}`)
      return upstream
    },
  }

  const preview = new ContainerPreviewTicketStore()
  const live = new LiveBrowserTicketStore()
  const bridge = channel === 'preview'
    ? createContainerPreviewBridge({ ...deps, tickets: preview })
    : createLiveBrowserBridge({ ...deps, tickets: live })
  const server = createServer()
  server.on('upgrade', (req, socket, head) => {
    if (!bridge.handleUpgrade(req, socket, head)) socket.destroy()
  })
  server.listen(0, host)
  await once(server, 'listening')
  const local = server.address()
  assert.ok(typeof local === 'object' && local)
  const path = channel === 'preview' ? CONTAINER_PREVIEW_PUBLIC_WS_PATH : LIVE_BROWSER_PUBLIC_WS_PATH
  const protocols = () => channel === 'preview'
    ? [CONTAINER_PREVIEW_TICKET_PROTOCOL, preview.issue(42n, 'http://localhost:3000/', undefined).ticket]
    : [LIVE_BROWSER_TICKET_PROTOCOL, `ticket.${live.issue(42n, 'main').ticket}`]
  const url = `ws://${host}:${local.port}${path}`
  const browser = new WebSocket(url, protocols(), { origin })
  t.after(async () => {
    browser.terminate()
    await bridge.shutdown()
    release()
    for (const ws of backend.clients) ws.terminate()
    await Promise.all([
      new Promise<void>(resolve => backend.close(() => resolve())),
      new Promise<void>(resolve => server.close(() => resolve())),
    ])
  })
  const frames: number[] = []
  const notices: { type: string; status?: string; code?: string; retryable?: boolean }[] = []
  browser.on('message', (data, binary) => {
    if (binary) frames.push(Number(data.toString()))
    else notices.push(JSON.parse(data.toString()))
  })
  await once(browser, 'open')
  const controls: string[] = []
  backend.on('connection', ws => {
    ws.on('message', raw => controls.push(raw.toString()))
  })

  async function ready() {
    const connected = once(backend, 'connection')
    release()
    const [container] = await connected as [WebSocket]
    assert.ok(upstream)
    if (upstream.readyState !== WebSocket.OPEN) await once(upstream, 'open')
    await roundTrip(upstream)
    return { container, upstream }
  }
  const counts = () => ({ pins, releases, active: bridge.activeCount() })
  return { browser, bridge, notices, frames, controls, ready, release, counts, url, protocols }
}

for (const channel of ['preview', 'live'] as const) {
  test(`${channel}: early controls stay FIFO at capacity; open frame and close code are channel specific`, { timeout }, async t => {
    const c = await connect(t, channel)
    const sent = Array.from({ length: 64 }, (_, ts) => JSON.stringify({ type: 'ping', ts }))
    for (const text of sent) c.browser.send(text)
    await roundTrip(c.browser)
    const { container } = await c.ready()
    if (channel === 'preview') assert.equal(JSON.parse(c.controls.shift()!).type, 'preview.open')
    assert.deepEqual(c.controls, sent)
    assert.deepEqual(c.counts(), { pins: 1, releases: 0, active: 1 })

    container.send(JSON.stringify({ type: 'preview.status', status: 'loading' }))
    const closed = once(c.browser, 'close')
    container.close(4001, 'replacement')
    const [code] = await closed
    assert.equal(code, channel === 'preview' ? 1011 : 4001)
    assert.equal(c.notices.some(n => n.status === 'loading'), channel === 'preview')
    assert.deepEqual(c.notices.filter(n => n.code).map(n => [n.type, n.code, n.retryable]),
      channel === 'preview' ? [['preview.error', 'CONTAINER_CLOSED', true]] : [])
    await c.bridge.shutdown()
    assert.deepEqual(c.counts(), { pins: 1, releases: 1, active: 0 })
  })

  for (const bound of ['64 messages', '128 KiB'] as const) {
    test(`${channel}: input above ${bound} closes once; late endpoint cannot revive the session`, { timeout }, async t => {
      const c = await connect(t, channel)
      const closed = once(c.browser, 'close')
      if (bound === '64 messages') {
        for (let ts = 0; ts < 64; ts++) c.browser.send(JSON.stringify({ type: 'ping', ts }))
      } else {
        const text = (value: string) => JSON.stringify({ type: 'insert_text', text: value })
        const room = 64 * 1024 - Buffer.byteLength(text(''))
        const control = text('界'.repeat(Math.floor(room / 3)) + 'x'.repeat(room % 3))
        assert.equal(Buffer.byteLength(control), 64 * 1024)
        c.browser.send(control)
        c.browser.send(control)
      }
      await roundTrip(c.browser) // exactly at the high-water mark is legal
      c.browser.send(JSON.stringify({ type: 'ping' }))
      const [code] = await closed
      assert.equal(code, 1009)
      assert.deepEqual(c.notices.filter(n => n.code).map(n => [n.type, n.code, n.retryable]),
        [[channel === 'preview' ? 'preview.error' : 'error', 'EARLY_INPUT_OVERFLOW', true]])
      c.release()
      await setImmediate()
      assert.deepEqual(c.counts(), { pins: 0, releases: 0, active: 0 })
    })
  }

  test(`${channel}: a failed handshake does not evict the active session or strand its replacement`, { timeout }, async t => {
    const c = await connect(t, channel)
    await c.ready()
    // Valid ticket, but the WS implementation declines an unsupported protocol version.
    const rejected = get(c.url.replace('ws:', 'http:'), {
      headers: {
        origin,
        connection: 'Upgrade',
        upgrade: 'websocket',
        'sec-websocket-key': Buffer.alloc(16).toString('base64'),
        'sec-websocket-version': '12',
        'sec-websocket-protocol': c.protocols().join(', '),
      },
    })
    const [res] = await once(rejected, 'response')
    res.resume()
    assert.equal(res.statusCode, 400)
    assert.deepEqual(c.counts(), { pins: 1, releases: 0, active: 1 })
    await roundTrip(c.browser)

    const closed = once(c.browser, 'close')
    const replacement = new WebSocket(c.url, c.protocols(), { origin })
    try {
      await once(replacement, 'open')
      assert.equal((await closed)[0], 1000)
      await roundTrip(replacement)
      assert.deepEqual(c.counts(), { pins: 2, releases: 1, active: 1 })
    } finally {
      replacement.terminate()
    }
  })

  test(`${channel}: backpressure keeps the newest frame and never replays an older frame after recovery`, { timeout }, async t => {
    const c = await connect(t, channel)
    const { container, upstream } = await c.ready()
    const limit = 2 * 1024 * 1024
    let buffered = limit
    t.mock.getter(WebSocket.prototype, 'bufferedAmount', () => buffered)
    // Drive only the upstream message callbacks and drain clock synchronously.
    // Bytes still travel over the real public connection to the client.
    const frame = (id: number) => upstream.emit('message', Buffer.from(String(id)), true)
    t.mock.timers.enable({ apis: ['setTimeout'] })
    try {
      frame(1) // exactly at the limit is writable
      buffered++
      frame(2)
      frame(3)
      t.mock.timers.tick(25) // still congested
      buffered = 0
      t.mock.timers.tick(25) // only 3 drains
      buffered = limit + 1
      frame(4)
      buffered = 0
      frame(5) // beats the timer; 4 is now stale
      t.mock.timers.tick(25)
    } finally {
      t.mock.timers.reset()
    }
    const closed = once(c.browser, 'close')
    container.close()
    await closed
    assert.deepEqual(c.frames, [1, 3, 5])
  })
}

test('a failing generation release cannot interrupt bridge shutdown', { timeout }, async t => {
  const c = await connect(t, 'preview', () => { throw new Error('release failed') })
  await c.ready()
  const closed = once(c.browser, 'close')
  await c.bridge.shutdown()
  assert.equal((await closed)[0], 1001)
  assert.deepEqual(c.counts(), { pins: 1, releases: 1, active: 0 })
})
