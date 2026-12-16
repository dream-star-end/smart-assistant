import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import type {
  HttpRequestInitLike,
  HttpResponseLike,
  RuntimeEnvAdapter,
  RuntimeLifecycleEvent,
  WebSocketLike,
} from '../adapters'
import { ChatSocketCore } from '../chat/socketCore/chatSocketCore'
import type { ChatSocketHostAdapter } from '../chat/socketCore/types'

class MockSocket implements WebSocketLike {
  readyState = 0
  bufferedAmount = 0
  sent: string[] = []
  closedWith: { code?: number; reason?: string } | null = null
  onopen: ((ev: unknown) => void) | null = null
  onmessage: ((ev: { data: unknown }) => void) | null = null
  onclose: ((ev: { code?: number; reason?: string; wasClean?: boolean }) => void) | null = null
  onerror: ((ev: unknown) => void) | null = null

  constructor(
    public readonly url: string,
    public readonly protocols?: string[],
  ) {}

  send(data: string): void {
    this.sent.push(data)
  }

  close(code?: number, reason?: string): void {
    this.readyState = 3
    this.closedWith = { code, reason }
    this.onclose?.({ code, reason, wasClean: true })
  }

  open(): void {
    this.readyState = 1
    this.onopen?.({})
  }

  receive(frame: unknown): void {
    this.onmessage?.({ data: JSON.stringify(frame) })
  }
}

function createHarness(clientKind: RuntimeEnvAdapter['clientKind'] = 'mobile') {
  let online = true
  let background = false
  const sockets: MockSocket[] = []
  const bgListeners = new Set<(bg: boolean) => void>()
  const netListeners = new Set<(on: boolean) => void>()
  const lifeListeners = new Map<RuntimeLifecycleEvent, Set<() => void>>()

  const runtimeEnv: RuntimeEnvAdapter = {
    clientKind,
    clientVersion: '1.0.0-test',
    isBackground: () => background,
    isOnline: () => online,
    createWebSocket: (url, protocols) => {
      const sock = new MockSocket(url, protocols)
      sockets.push(sock)
      return sock
    },
    fetch: async (_input: string, _init?: HttpRequestInitLike): Promise<HttpResponseLike> => ({
      ok: true,
      status: 200,
      json: async () => ({}),
      text: async () => '',
    }),
    subscribeBackgroundChange: (cb) => {
      bgListeners.add(cb)
      return () => bgListeners.delete(cb)
    },
    subscribeNetworkChange: (cb) => {
      netListeners.add(cb)
      return () => netListeners.delete(cb)
    },
    subscribeLifecycleEvent: (ev, cb) => {
      let set = lifeListeners.get(ev)
      if (!set) {
        set = new Set()
        lifeListeners.set(ev, set)
      }
      set.add(cb)
      return () => set?.delete(cb)
    },
  }

  const host: ChatSocketHostAdapter = {
    runtimeEnv,
    resolveWsUrl: () => 'wss://unit.openclaude.test/ws/user-chat-bridge',
    detectClientDeviceClass: () => 'mobile',
  }

  const socket = new ChatSocketCore({
    getToken: () => 'jwt-test-token',
    getAuthEpoch: () => 1,
    silentRefresh: async (epoch) => ({ kind: 'transient', epoch, retryAfterMs: 500 }),
    onAuthExpired: () => {},
    defaultAgentId: 'main',
    host,
  })

  return {
    socket,
    sockets,
    host,
    setOnline(next: boolean) {
      online = next
      for (const cb of netListeners) cb(next)
    },
    setBackground(next: boolean) {
      background = next
      for (const cb of bgListeners) cb(next)
    },
    emitLifecycle(ev: RuntimeLifecycleEvent) {
      for (const cb of lifeListeners.get(ev) ?? []) cb()
    },
    listenerCounts() {
      let lifeCount = 0
      for (const s of lifeListeners.values()) lifeCount += s.size
      return { bg: bgListeners.size, net: netListeners.size, life: lifeCount }
    },
  }
}

describe('ChatSocketCore zero-DOM transport & lifecycle hooks (P1-3B)', () => {
  it('carries an explicit Ultra only with its own fresh prompt on the regular chat transport', async () => {
    const h = createHarness()
    h.socket.start()
    try {
      const normal = { sessId: 'ultra-one', agentId: 'main', model: 'gpt-6.3-astra', collabMode: 'team' as const }
      await h.socket.sendMessage({ ...normal, text: 'fresh', effortLevel: 'ultra' })
      await h.socket.sendMessage({ ...normal, text: 'next', effortLevel: 'medium' })
      const [first, second] = h.socket.offlineQueue.map(item => item.payload)
      assert.equal(first!.type, 'inbound.message')
      assert.equal(first!.content.text, 'fresh')
      assert.equal(first!.effortLevel, 'ultra')
      assert.equal(first!.model, normal.model)
      assert.equal(first!.serviceTier, undefined)
      assert.equal(first!.collabMode, 'team')
      assert.equal(second!.effortLevel, 'medium')
      assert.notEqual(first!.clientMessageId, second!.clientMessageId)
    } finally {
      h.socket.stop()
    }
  })

  it('only forwards an explicit cross-family opt-in on a swarm message', async () => {
    const h = createHarness()
    h.socket.start()
    for (const [id, mode, enabled] of [
      ['one', 'swarm', undefined], ['two', 'swarm', true], ['three', 'solo', true],
    ] as const) {
      await h.socket.sendMessage({
        sessId: id, agentId: 'main', text: id, collabMode: mode, swarmAllowCrossFamily: enabled,
      })
      const payload = h.socket.offlineQueue.at(-1)!.payload
      assert.equal(payload.swarmAllowCrossFamily, id === 'two' ? true : undefined)
    }
    h.socket.stop()
  })

  it('connects, pumps offline queued user dispatches on relay_ready, and claims/releases steer in bare Node', async () => {
    const h = createHarness()
    h.socket.start()
    assert.deepEqual(h.listenerCounts(), { bg: 1, net: 1, life: 4 })

    // Queue a message while gateReady is false (offline queue)
    const sentOk = await h.socket.sendMessage({
      sessId: 'sess-1',
      agentId: 'main',
      text: 'hello mobile core',
      collabMode: 'swarm',
    })
    assert.equal(sentOk, true)
    assert.equal(h.socket.offlineQueue.length, 1)

    // Claim and release queued message for swarm steer before opening transport
    const msgId = h.socket.offlineQueue[0]!.msgId
    const claim = h.socket.claimQueuedSteer('sess-1', msgId)
    assert.ok(claim)
    assert.equal(claim.text, 'hello mobile core')
    assert.equal(await claim.ensureDurable(), true)
    assert.equal(claim.release({ definitelyNotDelivered: true }), true)

    // Unpause via sendQueuedNow and open gate -> WS opens and pumps on sys.relay_ready
    h.socket.sendQueuedNow('sess-1', msgId)
    h.socket.setGateReady(true)
    assert.equal(h.sockets.length, 1)
    const ws = h.sockets[0]!
    assert.equal(ws.url, 'wss://unit.openclaude.test/ws/user-chat-bridge')
    assert.deepEqual(ws.protocols, ['bearer', 'jwt-test-token'])

    ws.open()
    ws.receive({ type: 'sys.relay_ready' })
    const helloFrames = ws.sent
      .map((raw) => JSON.parse(raw) as { type?: string; clientDeviceClass?: string })
      .filter((f) => f.type === 'inbound.hello')
    assert.equal(helloFrames.length >= 1, true)
    assert.equal(helloFrames[0]?.clientDeviceClass, 'mobile')

    const inboundFrames = ws.sent
      .map((raw) => JSON.parse(raw) as { type?: string; clientDeviceClass?: string })
      .filter((f) => f.type === 'inbound.message')
    assert.equal(inboundFrames.length, 1)
    assert.equal(inboundFrames[0]?.clientDeviceClass, 'mobile')

    h.socket.stop()
    assert.deepEqual(h.listenerCounts(), { bg: 0, net: 0, life: 0 })
  })

  it('negotiates on a later browser connection and sends only a fresh hello once per generation', () => {
    for (const kind of ['mobile', 'web'] as const) {
      const h = createHarness(kind)
      try {
        h.socket.start()
        h.socket.setGateReady(true)
        const old = h.sockets[0]!
        old.open()
        old.receive({ type: 'sys.chat_offer', version: 1 })
        old.receive({ type: 'sys.chat_reattach', generation: 2 })
        assert.equal(old.sent.length, 1)
        assert.equal(h.sockets.length, 1)
        old.readyState = 3
        h.setOnline(false)
        h.setOnline(true)
        const current = h.sockets[1]!
        assert.equal(current.url, old.url + (kind === 'web' ? '?ingress=1' : ''))
        current.open()
        const before = current.sent.length
        h.socket.ensureSession('new-peer', 'main')
        old.receive({ type: 'sys.chat_reattach', generation: 5 })
        for (const generation of [0, 2, 2, 1]) current.receive({ type: 'sys.chat_reattach', generation })
        const sent = current.sent.slice(before).map(raw => JSON.parse(raw))
        if (kind === 'web') {
          assert.deepEqual(sent.map(f => f.type), ['inbound.hello'])
          assert.equal(sent[0].ingressGeneration, 2)
          assert.equal(sent[0].peers[0].peerId, 'new-peer')
        } else assert.deepEqual(sent, [])
        assert.equal(h.sockets.length, 2)
      } finally { h.socket.stop() }
    }
  })

  function offeredBrowser(kind: 'web' | 'mobile' = 'web') {
    const h = createHarness(kind)
    h.socket.start()
    h.socket.setGateReady(true)
    const old = h.sockets[0]!
    old.open()
    old.receive({ type: 'sys.chat_offer', version: 1 })
    old.readyState = 3
    h.setOnline(false)
    h.setOnline(true)
    const current = h.sockets[1]!
    current.open()
    return { ...h, old, current }
  }

  const challenge = { type: 'sys.chat_renew', generation: 2, nonce: 'ab'.repeat(16) }
  const result = { accessToken: 'rotated', accessExp: 999, remember: true }

  it('renews once on the fixed web endpoint, never sends a credential, never flushes on proof open', async () => {
    const { socket, sockets, current, old } = offeredBrowser()
    let calls = 0
    try {
      assert.deepEqual(current.protocols, ['bearer', 'chat-renew-v1', 'jwt-test-token'])
      socket.deps.getToken = () => 'latest-token'
      socket.deps.silentRefresh = async epoch => {
        calls++
        return { kind: 'success', epoch, result }
      }
      const before = current.sent.slice()
      old.receive(challenge)
      current.receive({ ...challenge, nonce: 'not-a-nonce' })
      current.receive({ ...challenge, generation: 2.5 })
      assert.equal(calls, 0)
      current.receive({ ...challenge, url: 'wss://other.test/ws/user-chat-renew' })
      current.receive(challenge)
      current.receive({ ...challenge, generation: 3 })
      await Promise.resolve()
      assert.equal(calls, 1)
      assert.equal(sockets.length, 3)
      const proof = sockets[2]!
      assert.equal(proof.url, 'wss://unit.openclaude.test/ws/user-chat-renew')
      assert.deepEqual(proof.protocols, ['bearer', 'r-' + challenge.nonce, 'latest-token'])
      proof.open()
      assert.equal(proof.closedWith?.code, 1000)
      assert.deepEqual(proof.sent, [])
      current.receive({ type: 'sys.chat_reattach', generation: 3 })
      assert.deepEqual(current.sent, before)
      current.receive({ type: 'sys.chat_reattach', generation: 2 })
      current.receive(challenge)
      assert.equal(calls, 1)
      assert.equal(current.sent.length, before.length + 1)
      assert.equal(JSON.parse(current.sent.at(-1)!).ingressGeneration, 2)
      assert.doesNotMatch(current.sent.join(''), /latest-token|rotated|abababab/)
      assert.equal(socket.ws, current)
    } finally { socket.stop() }
  })

  it('never opens a proof on stale, failed or cross-account refresh, stop, endpoint change or non-web', async () => {
    for (const mode of ['session', 'socket', 'stop', 'url', 'invalid', 'throw', 'mobile', 'stale', 'gate'] as const) {
      const { socket, sockets, current, host } = offeredBrowser(mode === 'mobile' ? 'mobile' : 'web')
      let calls = 0
      try {
        socket.deps.silentRefresh = async epoch => {
          calls++
          if (mode === 'throw') throw new Error('auth offline')
          if (mode === 'invalid') return { kind: 'invalid', epoch }
          return { kind: 'success', epoch: mode === 'stale' ? epoch + 1 : epoch, result }
        }
        current.receive(challenge)
        if (mode === 'session') socket.deps.getAuthEpoch = () => 2
        if (mode === 'socket') socket.bumpAuthEpoch()
        if (mode === 'stop') socket.stop()
        if (mode === 'gate') socket.setGateReady(false)
        if (mode === 'url') host.resolveWsUrl = () => 'wss://other.test/ws/user-chat-bridge'
        await Promise.resolve()
        assert.equal(calls, mode === 'mobile' ? 0 : 1, mode)
        assert.equal(sockets.length, 2, mode)
      } finally { socket.stop() }
    }
  })

  it('does not accept challenges on a plain web socket and cancels a pending proof on stop', async () => {
    const h = createHarness('web')
    try {
      h.socket.deps.silentRefresh = async epoch => ({ kind: 'success', epoch, result })
      h.socket.start()
      h.socket.setGateReady(true)
      const direct = h.sockets[0]!
      direct.open()
      direct.receive(challenge)
      await Promise.resolve()
      assert.equal(h.sockets.length, 1)
    } finally { h.socket.stop() }
    const { current, socket, sockets } = offeredBrowser()
    socket.deps.silentRefresh = async epoch => ({ kind: 'success', epoch, result })
    current.receive(challenge)
    await Promise.resolve()
    socket.stop()
    assert.equal(sockets[2]?.closedWith?.code, 1000)
  })

  it('reacts to RuntimeEnvAdapter network, background, and billing-paid lifecycle events', () => {
    const h = createHarness()
    h.socket.start()
    h.socket.setGateReady(true)
    assert.equal(h.sockets.length, 1)

    // Simulate socket close + network offline -> transitions to 离线
    h.sockets[0]!.readyState = 3
    h.setOnline(false)
    assert.equal(h.socket.statusLabel, '离线')

    // Network online -> reconnects immediately
    h.setOnline(true)
    assert.equal(h.sockets.length, 2)

    // Billing paid lifecycle event when disconnected triggers immediate reconnect
    h.sockets[1]!.readyState = 3
    h.emitLifecycle('billing-paid')
    assert.equal(h.sockets.length, 3)

    // Background -> foreground transitions cleanly without throwing
    h.sockets[2]!.open()
    h.setBackground(true)
    h.setBackground(false)

    h.socket.stop()
  })

  it('recovers from a latched offline state when returning to foreground while host is online', () => {
    const h = createHarness()
    try {
      h.socket.start()
      h.socket.setGateReady(true)
      const first = h.sockets[0]!
      first.open()
      first.readyState = 3
      h.setOnline(false)
      assert.equal(h.socket.statusLabel, '离线')

      // Simulate host network restored without firing `online` event before foreground resume
      h.host.isOnline = () => true
      h.setBackground(false)
      assert.equal(h.socket.isBrowserOnline, true)
      assert.equal(h.sockets.length, 2)
    } finally {
      h.socket.stop()
    }
  })
})
