import test from 'node:test'
import assert from 'node:assert/strict'
import { on, once } from 'node:events'
import { mkdtempSync, rmSync, statSync } from 'node:fs'
import http from 'node:http'
import os from 'node:os'
import path from 'node:path'
import { randomBytes } from 'node:crypto'
import { WebSocket, WebSocketServer } from 'ws'
import { startFrontdoor } from '../v5-selfhost-frontdoor.mjs'
import { startChatIngress } from '../v5-selfhost-chat-ingress.mjs'
import { createHandleUpgrade } from '../../packages/commercial/src/ws/bridge/upgradeHandshake.ts'
import { selfhostChatIngress } from '../../packages/commercial/src/ws/bridge/selfhostChatIngress.ts'
import { signAccess } from '../../packages/commercial/src/auth/jwt.ts'
import { ChatSocketCore } from '../../packages/client-core/src/chat/socketCore/chatSocketCore.ts'

const options = { timeout: 15000 }
const hello = (ingressGeneration, n) => ({
  type: 'inbound.hello', ingressGeneration,
  peers: [{ peerId: 'p', agentId: 'main', lastFrameSeq: n, inFlight: true }],
})
const work = id => ({ type: 'inbound.message', clientMessageId: id, text: 'not replayable' })
const send = (ws, data) => ws.send(JSON.stringify(data))
const receive = async ws => JSON.parse((await once(ws, 'message'))[0].toString())

async function rig(t, { deadlineMs = 4000 } = {}) {
  const directory = mkdtempSync(path.join(os.tmpdir(), 'chat-fd-'))
  const controlSocket = path.join(directory, 'route')
  const key = randomBytes(32)
  const holders = []
  const slots = {}
  const frames = []
  const events = []
  let fd, service
  const container = new WebSocketServer({ host: '127.0.0.1', port: 0 })
  t.after(async () => {
    for (const ws of holders) ws.terminate()
    await service?.close()
    await fd?.close()
    for (const slot of Object.values(slots)) {
      for (const ws of slot.wss.clients) ws.terminate()
      slot.server.close()
    }
    for (const ws of container.clients) ws.terminate()
    container.close()
    rmSync(directory, { force: true, recursive: true })
  })
  await once(container, 'listening')
  for (const name of ['A', 'B']) {
    const slot = slots[name] = {
      server: http.createServer(), wss: new WebSocketServer({ noServer: true }),
      active: true, admissions: 0, upgrades: [], secret: key,
    }
    // Production upgrade/auth/endpoint transport; only the application consumer
    // is an echo here. There is no dispatch store, model or provider in this rig.
    const deps = {
      chatIngress: { ...selfhostChatIngress(true, name), directory },
      get jwtSecret() { return slot.secret },
      pgPool: { query: async () => {
        if (slot.outage) throw new Error('unavailable')
        return { rows: [{ status: slot.active ? 'active' : 'suspended' }] }
      } },
      resolveContainerEndpoint: async () => ({ host: '127.0.0.1', port: container.address().port }),
    }
    const handle = createHandleUpgrade({
      deps, wss: slot.wss, config: { maxFrameBytes: 16 << 20 }, links: null,
      loadBridgeModelChecker: async () => null,
      loadBridgeAgentModelResolver: async () => null,
      adapters: { isInMaintenance: async () => false },
      startBridge: ({ userWs, containerWs, earlyMessages, uid }) => {
        slot.admissions++
        slot.ws = userWs
        if (slot.announceReady) send(userWs, { type: 'sys.relay_ready', automaticRecoveryOwner: 'master-v1' })
        const echo = data => {
          const frame = JSON.parse(data.toString())
          frames.push([name, frame])
          send(userWs, { slot: name, uid: String(uid), frame })
        }
        userWs.on('message', echo)
        userWs.on('close', () => containerWs.terminate())
        containerWs.on('error', () => {})
        for (const m of earlyMessages) echo(m.data)
      },
    })
    slot.server.on('upgrade', (req, socket, head) => {
      slot.upgrades.push(req.url)
      handle(req, socket, head)
    })
    slot.server.listen(0, '127.0.0.1')
    await once(slot.server, 'listening')
  }
  fd = await startFrontdoor({
    port: 0, controlSocket, initialSlot: 'A', stateFile: path.join(directory, 'route.json'),
    slotAPort: slots.A.server.address().port, slotBPort: slots.B.server.address().port,
  })
  service = await startChatIngress({
    directory, port: fd.port, controlSocket, deadlineMs, observe: event => events.push(event),
  })
  assert.equal(statSync(path.join(directory, 'handoff.sock')).mode & 0o077, 0)
  async function connect(uid = '3', suffix = '?ingress=1', renewable = false) {
    const { token } = await signAccess({ sub: uid, role: 'admin' }, key)
    const protocols = ['bearer', token]
    // The direct/legacy handler always reads the LAST protocol as the token.
    if (renewable) protocols.splice(1, 0, 'chat-renew-v1')
    const ws = new WebSocket('ws://127.0.0.1:' + fd.port + '/ws/user-chat-bridge' + suffix, protocols)
    holders.push(ws)
    const offer = suffix === '' && uid === '3' ? receive(ws) : null
    await once(ws, 'open')
    assert.equal(ws.protocol, 'bearer')
    if (offer) {
      assert.deepEqual(await offer, { type: 'sys.chat_offer', version: 1 })
    }
    const reply = receive(ws)
    send(ws, hello(undefined, 0))
    const first = await reply
    assert.equal(first.uid, uid)
    assert.equal(first.frame.type, 'inbound.hello')
    return ws
  }
  async function flip(slot) {
    const req = http.request({ socketPath: controlSocket, method: 'POST', path: '/switch' })
    req.end(JSON.stringify({ slot }))
    const [response] = await once(req, 'response')
    response.resume()
    assert.equal(response.statusCode, 200)
    await once(response, 'end')
  }
  async function renew(nonce, sub = '3', options = {}) {
    const { token } = await signAccess({ sub, role: 'admin' }, key, options)
    const proof = new WebSocket('ws://127.0.0.1:' + fd.port + '/ws/user-chat-renew',
      ['bearer', 'r-' + nonce, token])
    holders.push(proof)
    proof.on('error', () => {})
    const code = await new Promise(resolve => proof.once('close', resolve))
    return { code, token }
  }
  return { ...slots, service, frames, events, flip, connect, renew, directory,
    url: 'ws://127.0.0.1:' + fd.port + '/ws/user-chat-bridge',
    issue: async () => (await signAccess({ sub: '3', role: 'admin' }, key)).token,
  }
}

const challenge = async ws => {
  const result = await Promise.race([
    receive(ws),
    once(ws, 'close').then(([code]) => ({ closed: code })),
  ])
  assert.equal(result.type, 'sys.chat_renew', JSON.stringify(result))
  assert.match(result.nonce, /^[a-f0-9]{32}$/)
  assert.equal(result.generation, 2)
  return result.nonce
}

test('an expired original bearer really fails a legacy slot change', options, async t => {
  t.mock.timers.enable({ apis: ['Date'], now: Date.now() })
  const { A, B, connect, flip } = await rig(t)
  const ws = await connect()
  t.mock.timers.tick(16 * 60_000)
  await flip('B')
  const closing = once(ws, 'close')
  A.ws.close(4509, 'server_restart')
  assert.equal((await closing)[0], 1008)
  assert.equal(B.admissions, 0)
})

test('ChatSocketCore + real FD: one refresh after 16 minutes, same socket, updated cursor, no work replay even while draining', options, async t => {
  t.mock.timers.enable({ apis: ['Date'], now: Date.now() })
  const { A, B, flip, frames, url, events, service, issue } = await rig(t)
  const sockets = []
  let token = await issue()
  let refreshes = 0
  const core = new ChatSocketCore({
    defaultAgentId: 'main',
    host: {
      runtimeEnv: { clientKind: 'web', isOnline: () => true },
      resolveWsUrl: () => url,
      openWebSocket: (target, protocols) => {
        const ws = new WebSocket(target, protocols)
        sockets.push(ws)
        return ws
      },
    },
    getAuthEpoch: () => 4, getToken: () => token,
    silentRefresh: async epoch => {
      refreshes++
      token = await issue()
      return { kind: 'success', epoch, result: { accessToken: token, accessExp: 0, remember: true } }
    },
    onAuthExpired: () => assert.fail('unexpected expiry'),
  })
  t.after(() => core.stop())
  const session = core.ensureSession('p', 'main')
  core.setGateReady(true)
  const direct = sockets[0]
  // onopen sends hello immediately. startBridge echoes buffered input before
  // the offer, but a later hello follows it. Capture both, even in one read.
  const initial = []
  for await (const [data] of on(direct, 'message', { close: ['close'] })) {
    initial.push(JSON.parse(data.toString()))
    if (initial.length === 2) break
  }
  assert.equal(initial.length, 2)
  const offer = initial.find(m => m.type === 'sys.chat_offer')
  assert.deepEqual(offer, { type: 'sys.chat_offer', version: 1 })
  const echo = initial.find(m => m !== offer)
  assert.equal(echo.slot, 'A')
  assert.equal(echo.uid, '3')
  assert.equal(echo.frame.type, 'inbound.hello')
  const closed = once(direct, 'close')
  A.ws.close(4509, 'server_restart')
  await closed
  core.retryConnectNow()
  const retained = sockets[1]
  assert.equal((await receive(retained)).slot, 'A')
  assert.equal(service.active(), 1)
  const ready = receive(retained)
  send(A.ws, { type: 'sys.relay_ready', automaticRecoveryOwner: 'master-v1' })
  assert.equal((await ready).type, 'sys.relay_ready')
  const sent = receive(retained)
  assert.equal(await core.sendMessage({ sessId: 'p', agentId: 'main', text: 'only-on-A' }), true)
  const submitted = (await sent).frame
  assert.equal(submitted.type, 'inbound.message')
  assert.ok(submitted.clientMessageId)
  assert.equal(core.offlineQueue[0]?.state, 'awaiting_admission')
  session._lastFrameSeqByKey = { 'agent:main:webchat:dm:p': 64 }
  session._sendingInFlight = true
  t.mock.timers.tick(16 * 60_000)
  const stopped = service.close(true)
  B.announceReady = true
  await flip('B')
  const subscribed = new Promise(resolve => retained.on('message', data => {
    const msg = JSON.parse(data.toString())
    if (msg.slot === 'B' && msg.frame.type === 'inbound.hello') resolve(msg.frame)
  }))
  A.ws.close(4509, 'server_restart')
  const hello = await subscribed
  assert.equal(hello.peers[0].lastFrameSeq, 64)
  assert.equal(hello.peers[0].inFlight, true)
  assert.equal(hello.ingressGeneration, undefined)
  assert.equal(core.ws, retained)
  assert.equal(refreshes, 1)
  assert.equal(sockets.length, 3)
  assert.equal(sockets[2].url, url.replace('-bridge', '-renew'))
  assert.equal(B.admissions, 1)
  // An ordered response on B proves that nothing behind the hello replayed
  // the unacknowledged dispatch, even after a second sys.relay_ready.
  send(retained, { type: 'ping', id: 77 })
  assert.equal((await receive(retained)).frame.id, 77)
  assert.deepEqual(frames.filter(([, f]) => f.type === 'inbound.message'), [['A', submitted]])
  assert.equal(core.offlineQueue[0]?.state, 'awaiting_admission')
  assert.equal(JSON.stringify([events, frames, B.upgrades]).includes(token), false)
  assert.deepEqual(events.map(e => e.event), ['attached', 'renewed', 'changed', 'resubscribed'])
  core.stop()
  await stopped
})

test('a timed out challenge cannot reopen a session or release queued input', options, async t => {
  const { A, B, connect, flip, renew, frames } = await rig(t, { deadlineMs: 1500 })
  const ws = await connect('3', '?ingress=1', true)
  await flip('B')
  const ask = challenge(ws)
  A.ws.terminate()
  const nonce = await ask
  send(ws, work('blocked'))
  assert.equal((await once(ws, 'close'))[0], 4509)
  assert.notEqual((await renew(nonce)).code, 1000)
  assert.equal(B.admissions, 0)
  assert.equal(frames.length, 1)
})

test('browser renews after expiry on a single-use control upgrade; no bearer or prior work enters the replacement', options, async t => {
  t.mock.timers.enable({ apis: ['Date'], now: Date.now() })
  const { A, B, connect, flip, renew, frames, events } = await rig(t)
  const ws = await connect('3', '?ingress=1', true)
  send(ws, work('prior'))
  assert.equal((await receive(ws)).slot, 'A')
  t.mock.timers.tick(16 * 60_000)
  await flip('B')
  const ask = challenge(ws)
  A.ws.close(4509, 'server_restart')
  const nonce = await ask
  send(ws, hello(1, 7))
  send(ws, work('held'))
  assert.equal(B.admissions, 0)
  assert.notEqual((await renew(nonce, '4')).code, 1000)
  assert.notEqual((await renew(nonce, '3', { ttlSeconds: -5 })).code, 1000)
  assert.notEqual((await renew('0'.repeat(32))).code, 1000)
  assert.equal(B.admissions, 0)
  const changed = receive(ws)
  const { code, token } = await renew(nonce)
  assert.equal(code, 1000)
  assert.deepEqual(await changed, { type: 'sys.chat_reattach', generation: 2 })
  assert.notEqual((await renew(nonce)).code, 1000)
  const replies = []
  const done = new Promise(resolve => ws.on('message', data => {
    replies.push(JSON.parse(data.toString()))
    if (replies.length === 2) resolve()
  }))
  send(ws, hello(2, 27))
  await done
  assert.deepEqual(replies.map(r => r.frame), [JSON.parse(JSON.stringify(hello(undefined, 27))), work('held')])
  assert.equal(B.admissions, 1)
  assert.equal(ws.readyState, WebSocket.OPEN)
  assert.deepEqual(frames.filter(([, f]) => f.clientMessageId), [['A', work('prior')], ['B', work('held')]])
  assert.equal(JSON.stringify([frames, events, B.upgrades]).includes(token), false)
  assert.equal(JSON.stringify([frames, events, B.upgrades]).includes(nonce), false)
})

for (const failure of ['suspended', 'intervening cutover']) {
  test('a renewal cannot admit pending input after ' + failure, options, async t => {
    const { A, B, connect, flip, renew, frames } = await rig(t)
    const ws = await connect('3', '?ingress=1', true)
    await flip('B')
    const ask = challenge(ws)
    A.ws.terminate()
    const nonce = await ask
    send(ws, work('blocked'))
    if (failure === 'suspended') B.active = false
    else await flip('A')
    const closing = once(ws, 'close')
    await renew(nonce)
    assert.equal((await closing)[0], failure === 'suspended' ? 1008 : 4509)
    assert.equal(B.admissions, 0)
    assert.equal(A.admissions, 1)
    assert.equal(frames.length, 1)
  })
}

test('chat ingress: real FD survives A retirement and B loss; fresh cursors, no submitted work replay', options, async t => {
  const { A, B, service, frames, events, flip, connect } = await rig(t)
  const ws = await connect()
  assert.equal(service.active(), 1)
  assert.deepEqual(A.upgrades, ['/ws/user-chat-bridge?ingress=1', '/ws/user-chat-bridge?via=chat-v1'])
  send(ws, work('one'))
  assert.equal((await receive(ws)).slot, 'A')
  await flip('B')
  const first = receive(ws)
  A.ws.close(4509, 'server_restart')
  assert.deepEqual(await first, { type: 'sys.chat_reattach', generation: 2 })
  send(ws, work('held'))
  send(ws, { type: 'ping', id: 47 })
  assert.deepEqual(await receive(ws), { type: 'pong', id: 47 })
  assert.deepEqual(frames.map(([name]) => name), ['A', 'A'])
  const replies = []
  const pair = new Promise(resolve => {
    const onMessage = data => {
      replies.push(JSON.parse(data.toString()))
      if (replies.length === 2) { ws.off('message', onMessage); resolve() }
    }
    ws.on('message', onMessage)
  })
  send(ws, hello(2, 15))
  await pair
  assert.deepEqual(replies.map(m => m.frame), [JSON.parse(JSON.stringify(hello(undefined, 15))), work('held')])
  await flip('A')
  const second = receive(ws)
  B.ws.terminate()
  assert.deepEqual(await second, { type: 'sys.chat_reattach', generation: 3 })
  send(ws, hello(3, 19))
  assert.equal((await receive(ws)).slot, 'A')
  send(ws, work('after'))
  assert.equal((await receive(ws)).slot, 'A')
  assert.deepEqual(frames.filter(([, f]) => f.clientMessageId),
    [['A', work('one')], ['B', work('held')], ['A', work('after')]])
  assert.equal(ws.readyState, WebSocket.OPEN)
  assert.deepEqual(events.map(e => e.event), ['attached', 'changed', 'resubscribed', 'changed', 'resubscribed'])
  assert.equal(new Set(events.map(e => e.connection)).size, 1)
  assert.equal(A.admissions, 2)
  assert.equal(B.admissions, 1)
})

test('chat ingress: unchanged generation is not a retry license', options, async t => {
  const { A, B, connect } = await rig(t)
  const ws = await connect()
  A.ws.close(4509, 'server_restart')
  assert.equal((await once(ws, 'close'))[0], 4509)
  assert.deepEqual([A.admissions, B.admissions], [1, 0])
})

test('chat ingress: catalog unavailable and policy refusals cannot turn into admissions', options, async t => {
  const { A, B, connect, flip } = await rig(t)
  const ws = await connect()
  await flip('B')
  const event = { type: 'error', code: 'MODEL_CATALOG_UNAVAILABLE' }
  send(A.ws, event)
  A.ws.close(4507, 'retry explicitly')
  const closed = once(ws, 'close')
  assert.deepEqual(await receive(ws), event)
  assert.equal((await closed)[0], 4507)
  assert.equal(B.upgrades.length, 0)
  // A subsequent independent connect must authenticate; do not replay the
  // rejected request even after the authority becomes available.
  const recovered = await connect()
  assert.equal(B.admissions, 1)
  send(recovered, work('explicit'))
  assert.equal((await receive(recovered)).frame.clientMessageId, 'explicit')
})

for (const failure of ['status', 'jwt', 'outage']) {
  test('chat ingress: new master checks ' + failure + ' before accepting pending input', options, async t => {
    const { A, B, connect, flip } = await rig(t)
    const ws = await connect()
    if (failure === 'status') B.active = false
    else if (failure === 'outage') B.outage = true
    else B.secret = randomBytes(32)
    await flip('B')
    A.ws.close(4509, 'server_restart')
    assert.equal((await once(ws, 'close'))[0], failure === 'outage' ? 4509 : 1008)
    assert.equal(B.upgrades.length, 1)
    assert.equal(B.admissions, 0)
  })
}

test('chat ingress: drain applies only to new sockets, other users and ordinary clients bypass', options, async t => {
  assert.equal(selfhostChatIngress(false, 'A'), undefined)
  assert.equal(selfhostChatIngress(true, undefined), undefined)
  const { service, connect } = await rig(t)
  await connect('4')
  await connect('3', '')
  assert.equal(service.active(), 0)
  const retained = await connect()
  service.drain()
  await connect()
  assert.equal(service.active(), 1)
  send(retained, work('retained'))
  assert.equal((await receive(retained)).frame.clientMessageId, 'retained')
  const stopped = service.close(true)
  send(retained, work('draining'))
  assert.equal((await receive(retained)).frame.clientMessageId, 'draining')
  retained.close()
  await stopped
})

test('rolling upgrade: new browser on v1 ingress or direct fallback still authenticates with bearer last', options, async t => {
  const { service, directory, connect, flip, A, B, renew } = await rig(t)
  rmSync(path.join(directory, 'renew-ready'))
  const ws = await connect('3', '?ingress=1', true)
  assert.equal(service.active(), 1)
  await flip('B')
  A.ws.close(4509, 'server_restart')
  assert.deepEqual(await receive(ws), { type: 'sys.chat_reattach', generation: 2 })
  send(ws, hello(2, 28))
  assert.equal((await receive(ws)).slot, 'B')
  service.drain()
  await connect('3', '?ingress=1', true)
  assert.equal(service.active(), 1)
  assert.notEqual((await renew('0'.repeat(32))).code, 1000)
  assert.equal(B.admissions, 2)
})

test('chat ingress: hold limit fails closed without forwarding a partial batch', options, async t => {
  const { A, frames, flip, connect } = await rig(t)
  const ws = await connect()
  await flip('B')
  A.ws.close(4509, 'server_restart')
  assert.equal((await receive(ws)).generation, 2)
  for (let i = 0; i <= 128; ++i) send(ws, work('held-' + i))
  assert.equal((await once(ws, 'close'))[0], 4509)
  assert.equal(frames.length, 1)
})

test('chat ingress: stale hello does not unlock a replacement, bounded timeout closes', options, async t => {
  const { A, B, frames, flip, connect } = await rig(t, { deadlineMs: 1200 })
  const ws = await connect()
  await flip('B')
  A.ws.terminate()
  assert.equal((await receive(ws)).generation, 2)
  send(ws, hello(1, 9))
  send(ws, work('held'))
  assert.equal((await once(ws, 'close'))[0], 4509)
  assert.equal(B.admissions, 1)
  assert.equal(frames.length, 1)
})
