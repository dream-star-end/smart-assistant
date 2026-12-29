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
import { createMemorySessionStorage } from '../hosts/memorySessionStorage'
import type { SessionSnapshot } from '../chat/sessionSnapshot'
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

function createHarness(clientKind: RuntimeEnvAdapter['clientKind'] = 'mobile', store?: ReturnType<typeof createMemorySessionStorage>) {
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
    ...(store ? {
      claimPendingDispatch: store.claimPendingDispatch.bind(store),
      deletePendingDispatch: store.deletePendingDispatch.bind(store),
      persistPendingDispatch: store.putPendingDispatch.bind(store),
    } : {}),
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

function snapshot(active: string, status: 'accepted' | 'terminal'): SessionSnapshot {
  const now = Date.now()
  return {
    v: 1, sessionId: 'queue', asOf: now,
    dispatch: {
      id: `d-${active}`, agentId: 'main', clientMessageId: active, status, since: now,
      attempt: 1, acceptedAt: now, terminalAt: status === 'terminal' ? now : null,
      outcome: status === 'terminal' ? 'completed' : null,
    },
    streamKey: null, frames: [], pendingPermissions: { items: [], completeness: 'complete' },
    lastFrameSeq: null, lastFrameAt: null, engineReady: true, turnStatus: null, usage: null,
    credits: null, hasMore: false, nextAfterSeq: 0, gap: null, reconcile: null,
  }
}

describe('OCV5-1478: session selection is not a per-turn routing snapshot', () => {
  const sid = 'webmodel001'

  it('never publishes a restored choice or desktop projection on the first send from another device', async t => {
    const { socket } = createHarness('desktop')
    t.after(() => socket.stop())
    const writes: string[] = []
    socket.deps.ensureServerSession = async () => true
    socket.deps.persistSessionModel = (_, model) => { writes.push(model) }
    socket.loadStored({
      id: sid, agentId: 'main', title: 'Older tab', createdAt: 1, lastAt: 2,
      _selectedModelId: 'gpt-6-luna',
      messages: [{ id: 'first', role: 'user', text: 'earlier', ts: 2, status: 'sent' }],
    })
    const model = 'gpt-6-luna-remote'
    assert.equal(await socket.sendMessage({ sessId: sid, agentId: 'main', model, text: 'next' }), true)
    assert.equal(await socket.ensureServerSession(sid, 'main'), true)
    const stored = socket.toStored(sid)!
    assert.equal(stored._lastRouting?.model, model)
    assert.equal(stored.messages.at(-1)?._routing?.model, model)
    assert.equal(stored._selectedModelId, 'gpt-6-luna')
    assert.deepEqual(writes, [])
  })

  it('converges a real draft after promotion and an explicit switch during PUT, never after reload', async t => {
    const { socket } = createHarness('web')
    const other = createHarness('mobile').socket
    t.after(() => { socket.stop(); other.stop() })
    let draft = sid
    const writes: string[] = []
    socket.deps.isLocalDraft = id => id === draft
    socket.deps.persistSessionModel = other.deps.persistSessionModel = (_, model) => { writes.push(model) }
    other.deps.ensureServerSession = () => true
    let finish!: () => void
    socket.deps.ensureServerSession = (_, _agent, _title, submitted) => {
      assert.equal(submitted, 'A')
      return new Promise<'created'>(resolve => { finish = () => resolve('created') })
    }
    socket.ensureSession(sid, 'main')
    socket.setSessionModel(sid, 'A')
    draft = 'another-draft'
    const pending = socket.ensureServerSession(sid, 'main')
    await Promise.resolve()
    socket.setSessionModel(sid, 'B')
    const snapshot = socket.toStored(sid)!
    assert.ok(!('_pendingDraftModelId' in snapshot))
    other.loadStored(snapshot)
    assert.equal(await other.ensureServerSession(sid, 'main'), true)
    assert.deepEqual(writes, [])
    finish()
    assert.equal(await pending, true)
    assert.equal(await socket.ensureServerSession(sid, 'main'), true)
    assert.deepEqual(writes, ['B'])
  })

  it('a late PUT for a removed session cannot finalize a replacement with the same id', async t => {
    const { socket } = createHarness()
    t.after(() => socket.stop())
    const finishes: Array<(ok: boolean) => void> = []
    const writes: string[] = []
    socket.deps.isLocalDraft = id => id === sid
    socket.deps.ensureServerSession = () => new Promise<boolean>(resolve => finishes.push(resolve))
    socket.deps.persistSessionModel = (_, model) => { writes.push(model) }
    socket.ensureSession(sid, 'main')
    socket.setSessionModel(sid, 'A')
    const old = socket.ensureServerSession(sid, 'main')
    await Promise.resolve()
    socket.removeSession(sid)
    socket.ensureSession(sid, 'main')
    socket.setSessionModel(sid, 'B')
    const replacement = socket.ensureServerSession(sid, 'main')
    await Promise.resolve()
    finishes[0]!(true)
    assert.equal(await old, false)
    assert.equal(socket.ensureServerSession(sid, 'main'), replacement)
    assert.deepEqual(writes, [])
    finishes[1]!(true)
    assert.equal(await replacement, true)
    assert.deepEqual(writes, ['B'])
  })
})

describe('OCV5-1367: waiting prompts survive transport and page replacement', () => {
  const id = 'queue'
  const request = { sessId: id, agentId: 'main', text: 'behind', displayText: 'preview', effortLevel: 'high' as const }
  const connect = (h: ReturnType<typeof createHarness>) => {
    h.socket.setGateReady(true)
    const ws = h.sockets.at(-1)!
    ws.open()
    ws.receive({ type: 'sys.relay_ready' })
    return () => ws.sent.map(raw => JSON.parse(raw)).filter(f => f.type === 'inbound.message')
  }

  it('keeps the active predecessor on reload, sends exact FIFO payloads once only after terminal proof', async t => {
    const store = createMemorySessionStorage('owner')
    const a = createHarness('web', store)
    const b = createHarness('web', store)
    t.after(() => { a.socket.stop(); b.socket.stop(); store.close() })
    a.socket.start()
    const before = connect(a)
    a.socket.beginTurn(a.socket.ensureSession(id, 'main'), 'active', 'main')
    await a.socket.sendMessage(request)
    await a.socket.sendMessage({ ...request, text: 'third' })
    const exact = a.socket.offlineQueue.map(item => structuredClone(item.payload))
    await store.putSession(a.socket.toStored(id)!)
    assert.deepEqual(before(), [])
    const stored = (await store.getAllForHydration())[0]!
    assert.deepEqual(stored._pendingDispatches?.map(item => item.payload), exact)
    a.socket.stop()
    b.socket.start()
    b.socket.loadStored(stored)
    const sent = connect(b)
    const apply = (active: string, status: 'accepted' | 'terminal') =>
      b.socket.applySessionSnapshot(id, snapshot(active, status), { via: 'ws', requestedAt: Date.now(), asked: active })
    await apply('active', 'accepted')
    assert.deepEqual(sent(), [])
    await apply('active', 'terminal')
    await apply('active', 'terminal')
    assert.deepEqual(sent(), exact.slice(0, 1))
    await apply(exact[0]!.clientMessageId!, 'terminal')
    assert.deepEqual(sent(), exact)
  })

  it('waits for the replacement turn after a restart even if the whole session write was lost', async t => {
    const store = createMemorySessionStorage('owner')
    const a = createHarness('web', store)
    const b = createHarness('web', store)
    t.after(() => { a.socket.stop(); b.socket.stop(); store.close() })
    a.socket.start()
    a.socket.beginTurn(a.socket.ensureSession(id, 'main'), 'old', 'main')
    await a.socket.sendMessage(request)
    const exact = a.socket.offlineQueue[0]!.payload
    b.socket.start()
    b.socket.loadStored((await store.getAllForHydration())[0]!)
    const sent = connect(b)
    await b.socket.applySessionSnapshot(id, snapshot('replacement', 'accepted'), {
      via: 'ws', requestedAt: Date.now(), asked: 'old',
    })
    assert.deepEqual(sent(), [])
    assert.equal(b.socket.sessions.get(id)?._activeClientMessageId, 'replacement')
    await b.socket.applySessionSnapshot(id, snapshot('replacement', 'terminal'), {
      via: 'ws', requestedAt: Date.now(), asked: 'replacement',
    })
    assert.deepEqual(sent(), [exact])
  })

  it('merges a late journal into an existing route once, without reviving an edited item', async t => {
    const store = createMemorySessionStorage('owner')
    const a = createHarness('web', store)
    const b = createHarness('web', store)
    t.after(() => { a.socket.stop(); b.socket.stop(); store.close() })
    a.socket.start()
    a.socket.beginTurn(a.socket.ensureSession(id, 'main'), 'first', 'main')
    await a.socket.sendMessage(request)
    const staged = (await store.getPendingDispatches())[0]!
    const stored = (await store.getAllForHydration())[0]!
    b.socket.start()
    const route = b.socket.ensureSession(id, 'main')
    b.socket.beginTurn(route, 'live', 'main')
    const sent = connect(b)
    b.socket.loadStored(stored)
    b.socket.loadStored(stored)
    assert.equal(route._activeClientMessageId, 'live')
    assert.equal(b.socket.offlineQueue.length, 1)
    assert.equal(b.socket.editQueuedMessage(id, staged.msgId), request.text)
    await store.putPendingDispatch(id, staged)
    assert.deepEqual(await store.getPendingDispatches(), [])
    await b.socket.applySessionSnapshot(id, snapshot('live', 'terminal'), {
      via: 'ws', requestedAt: Date.now(), asked: 'live',
    })
    assert.deepEqual(sent(), [])
  })

  it('keeps manual stop paused on reload, and preserves journal-only payloads when the session write lagged', async t => {
    const store = createMemorySessionStorage('owner')
    const a = createHarness('web', store)
    const b = createHarness('web', store)
    t.after(() => { a.socket.stop(); b.socket.stop(); store.close() })
    a.socket.start()
    a.socket.beginTurn(a.socket.ensureSession(id, 'main'), 'active', 'main')
    await a.socket.sendMessage(request)
    const queued = a.socket.offlineQueue[0]!
    a.socket.stopTurn(id)
    const stored = a.socket.toStored(id)!
    assert.equal(stored._dispatchPaused, true)
    await store.putSession({ ...stored, messages: [], _sendingInFlight: false, _activeClientMessageId: undefined })
    b.socket.start()
    b.socket.loadStored((await store.getAllForHydration())[0]!)
    const sent = connect(b)
    assert.equal(b.socket.sessions.get(id)?.messages.find(m => m.id === queued.msgId)?.text, 'preview')
    assert.equal(b.socket.sessions.get(id)?._sendingInFlight, false)
    assert.deepEqual(sent(), [])
    assert.equal(b.socket.discardQueuedMessage(id, queued.msgId), true)
    assert.deepEqual(await store.getPendingDispatches(), [])
  })

  it('does not blind-send or revive stale queued rows after settlement; incomplete drafts stay editable', async t => {
    const h = createHarness('web')
    t.after(() => h.socket.stop())
    h.socket.start()
    h.socket.loadStored({
      id, agentId: 'main', title: '', createdAt: 1, lastAt: 3, _settledDispatchMsgIds: ['done'],
      messages: ['done', 'orphan'].map(mid => ({ id: mid, role: 'user', status: 'queued', text: mid, ts: 2 })),
    })
    const sent = connect(h)
    const rows = h.socket.sessions.get(id)!.messages
    assert.ok(rows.find(m => m.id === 'orphan')?._queueRestoreOnly)
    assert.deepEqual(rows.filter(m => m.status === 'queued').map(m => m.id), ['orphan'])
    assert.equal(h.socket.editQueuedMessage(id, 'orphan'), 'orphan')
    assert.deepEqual(sent(), [])
  })
})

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

  it('binds Persistent effort to its single queued request without persistentLimits and never leaks to following turns', async t => {
    const h = createHarness()
    h.socket.start()
    t.after(() => h.socket.stop())
    const normal = { sessId: 'persistent-one', agentId: 'main', model: 'gpt-6.3-astra', collabMode: 'solo' as const }
    await h.socket.sendMessage({ ...normal, text: 'long', effortLevel: 'persistent' })
    await h.socket.sendMessage({ ...normal, text: 'normal', effortLevel: 'high' })
    await h.socket.sendMessage({ ...normal, text: 'default' })
    const [first, next, third] = h.socket.offlineQueue.map(item => item.payload)
    assert.equal(first!.effortLevel, 'persistent')
    assert.equal(first!.persistentLimits, undefined)
    assert.equal(first!.collabMode, 'solo')
    assert.equal(next!.effortLevel, 'high')
    assert.equal(next!.persistentLimits, undefined)
    assert.equal(third!.effortLevel, undefined)
    assert.equal(third!.persistentLimits, undefined)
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

  it('supports sys.chat_offer and sys.chat_renew when bridge URL carries ?device=<id>', async () => {
    const deviceUrl = 'wss://unit.openclaude.test/ws/user-chat-bridge?device=11111111-1111-4111-8111-111111111111'
    const h = createHarness('web')
    h.host.resolveWsUrl = () => deviceUrl
    try {
      h.socket.start()
      h.socket.setGateReady(true)
      const first = h.sockets[0]!
      assert.equal(first.url, deviceUrl)
      first.open()
      first.receive({ type: 'sys.chat_offer', version: 1 })
      first.readyState = 3
      h.setOnline(false)
      h.setOnline(true)
      const upgraded = h.sockets[1]!
      assert.equal(upgraded.url, `${deviceUrl}&ingress=1`)
      assert.deepEqual(upgraded.protocols, ['bearer', 'chat-renew-v1', 'jwt-test-token'])
      upgraded.open()
      h.socket.deps.getToken = () => 'device-rotated-token'
      h.socket.deps.silentRefresh = async epoch => ({ kind: 'success', epoch, result })
      upgraded.receive(challenge)
      await Promise.resolve()
      assert.equal(h.sockets.length, 3)
      const proof = h.sockets[2]!
      assert.equal(proof.url, 'wss://unit.openclaude.test/ws/user-chat-renew')
      assert.deepEqual(proof.protocols, ['bearer', 'r-' + challenge.nonce, 'device-rotated-token'])
      proof.open()
      assert.equal(proof.closedWith?.code, 1000)
    } finally { h.socket.stop() }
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

  it('ensureSession backfills default 新对话 title without overwriting custom title', async () => {
    const h = createHarness()
    try {
      const created = h.socket.ensureSession('sess-title-backfill', 'main')
      assert.equal(created.title, '新对话')

      // This host omits scheduleFrame, so notifications flush on the next microtask.
      await Promise.resolve()
      let notifications = 0
      const unsub = h.socket.subscribe(() => {
        notifications += 1
      })

      h.socket.ensureSession('sess-title-backfill', 'main', '新对话')
      await Promise.resolve()
      assert.equal(created.title, '新对话')
      assert.equal(notifications, 0)

      const backfilled = h.socket.ensureSession('sess-title-backfill', 'main', '请咨询顾问核对约束')
      assert.equal(backfilled, created)
      assert.equal(backfilled.title, '请咨询顾问核对约束')
      await Promise.resolve()
      assert.equal(notifications, 1)

      const kept = h.socket.ensureSession('sess-title-backfill', 'main', '后续标题不应覆写')
      assert.equal(kept.title, '请咨询顾问核对约束')
      await Promise.resolve()
      assert.equal(notifications, 1)

      unsub()
    } finally {
      h.socket.stop()
    }
  })
})

describe('durable hydration dispatch', () => {
  it('drains later frames in order after failures and emits one content-free diagnostic per batch', async t => {
    const { socket } = createHarness()
    t.after(() => socket.stop())
    const warnings = t.mock.method(console, 'warn', () => {})
    const seen: number[] = []
    let notified = 0
    socket.scheduleNotify = () => { notified++ }
    socket.dispatch = frame => {
      if (frame.type !== 'pong') return
      seen.push(frame.id!)
      if (frame.id !== 3) throw new Error('private frame body')
    }
    await socket.runDurableLiveFrameHydration('s', async () => {
      for (const id of [1, 2, 3]) socket.durableHydrationStates.get('s')!.buffered.push({ type: 'pong', id })
    })
    assert.deepEqual(seen, [1, 2, 3])
    assert.equal(notified, 1)
    assert.equal(socket.durableHydrationStates.size, 0)
    assert.equal(socket.durableHydrationTails.size, 0)
    assert.deepEqual(warnings.mock.calls.map(c => c.arguments), [['[socketCore] buffered dispatch failures:', 2]])
  })

  it('keeps a rejected hydrate visible to its caller without poisoning the next read', async t => {
    const { socket } = createHarness()
    t.after(() => socket.stop())
    const order: string[] = []
    const first = socket.runDurableLiveFrameHydration('s', async () => {
      order.push('failed')
      throw new Error('page failed')
    })
    const second = socket.runDurableLiveFrameHydration('s', async () => { order.push('next') })
    await assert.rejects(first, /page failed/)
    await second
    assert.deepEqual(order, ['failed', 'next'])
    assert.equal(socket.durableHydrationTails.size, 0)
  })
})

describe('socket background failures', () => {
  it('deletes queued and claimed rows independently, reports one failure per removal and leaks no payloads', async t => {
    const { socket } = createHarness()
    t.after(() => socket.stop())
    const warnings = t.mock.method(console, 'warn', () => {})
    const sid = 'private-session'
    for (const text of ['one', 'two', 'three']) {
      await socket.sendMessage({ sessId: sid, agentId: 'main', collabMode: 'swarm', text })
    }
    const ids = socket.offlineQueue.map(item => item.msgId)
    assert.equal(ids.length, 3)
    const claim = socket.claimQueuedSteer(sid, ids[0]!)
    assert.ok(claim && await claim.ensureDurable())
    const deleted: string[] = []
    socket.deps.deletePendingDispatch = async (_, id, opts) => {
      if (opts?.terminal) deleted.push(id)
      if (id === ids[0]) throw Object.assign(new Error('cancelled'), { name: 'AbortError' })
      throw new Error('private failure')
    }
    socket.removeSession(sid)
    assert.deepEqual(deleted, ids)
    assert.equal(socket.sessions.has(sid), false)
    assert.equal(socket.offlineQueue.length, 0)
    assert.equal(socket.claimedSteerDispatches.size, 0)
    await Promise.resolve()
    assert.deepEqual(warnings.mock.calls.map(c => c.arguments), [['[socketCore] failed:', 'remove session queue']])
  })

  it('preserves a queued steer on failed durable release and does not log the private reason', async t => {
    const { socket } = createHarness()
    t.after(() => socket.stop())
    const warnings = t.mock.method(console, 'warn', () => {})
    const sessId = 'private-session'
    await socket.sendMessage({ sessId, agentId: 'main', collabMode: 'swarm', text: 'sensitive' })
    const id = socket.offlineQueue[0]!.msgId
    const claim = socket.claimQueuedSteer(sessId, id)
    assert.ok(claim && await claim.ensureDurable())
    socket.deps.persistPendingDispatch = async () => { throw new Error('private failure') }
    assert.equal(claim.release(), true)
    await Promise.resolve()
    assert.equal(socket.offlineQueue[0]?.msgId, id)
    assert.equal(socket.offlineQueue[0]?._steerPendingKey, claim.idempotencyKey)
    assert.equal(socket.sessions.get(sessId)?._dispatchPaused, true)
    assert.deepEqual(warnings.mock.calls.map(c => c.arguments), [['[socketCore] failed:', 'release steer']])
  })

  it('finishes stop settlement even when deleting the persisted control fails', async t => {
    const { socket } = createHarness()
    t.after(() => socket.stop())
    const warnings = t.mock.method(console, 'warn', () => {})
    const session = socket.ensureSession('origin', 'main')
    socket.beginTurn(session, 'active', 'main')
    socket.stopTurn(session.id)
    const id = session._stopSettlement!.controlId!
    socket.deps.deletePendingControl = async () => { throw new Error('private failure') }
    socket.settleControl(id, 'terminal')
    await Promise.resolve()
    assert.equal(session._stopSettlement, undefined)
    assert.equal(socket.controlQueue.length, 0)
    assert.deepEqual(warnings.mock.calls.map(c => c.arguments), [['[socketCore] failed:', 'clear control']])
  })

  it('continues teardown after a broken host unsubscribe, without logging repeated failures', t => {
    const h = createHarness()
    const warnings = t.mock.method(console, 'warn', () => {})
    const fail = () => { throw new Error('private failure') }
    h.host.runtimeEnv!.subscribeNetworkChange = () => fail
    h.host.runtimeEnv!.subscribeBackgroundChange = () => fail
    h.socket.start()
    assert.equal(h.listenerCounts().life, 4)
    h.socket.stop()
    assert.equal(h.listenerCounts().life, 0)
    assert.deepEqual(warnings.mock.calls.map(c => c.arguments), [['[socketCore] failed:', 'unsubscribe']])
  })

  it('observes rejected background reads and leaves stop settlement pending until a successful sync', async t => {
    const { socket } = createHarness()
    t.after(() => socket.stop())
    const warnings = t.mock.method(console, 'warn', () => {})
    const session = socket.ensureSession('origin', 'main')
    const reads: string[] = []
    socket.deps.syncSession = async id => {
      reads.push(id)
      throw new Error('private failure')
    }
    socket.syncHistoryNow(session.id)
    const settlement = { phase: 'sync' as const, controlId: 'private-control' }
    session._stopSettlement = settlement
    socket.syncSessionAndSettleStop(session.id)
    assert.deepEqual(reads, ['origin', 'origin'])
    await Promise.resolve()
    assert.equal(session._stopSettlement, settlement)
    assert.deepEqual(warnings.mock.calls.map(c => c.arguments), [
      ['[socketCore] failed:', 'session sync'],
      ['[socketCore] failed:', 'session sync'],
    ])
    socket.deps.syncSession = async () => true
    socket.syncSessionAndSettleStop(session.id)
    await Promise.resolve()
    assert.equal(session._stopSettlement, undefined)
  })

  it('reports a live sync rejection, but not an abort, offline sync or a late rejection after teardown', async t => {
    const { socket } = createHarness()
    const warnings = t.mock.method(console, 'warn', () => {})
    const sess = socket.ensureSession('origin', 'main')
    const hint = { type: 'sys.science_result' as const, sessionId: sess.id, jobId: 'job', ts: 1 }
    socket.deps.syncSession = async () => { throw Object.assign(new Error('cancelled'), { name: 'AbortError' }) }
    socket.dispatch(hint)
    await Promise.resolve()
    socket.deps.syncSession = async () => { throw new Error('private failure') }
    socket.isBrowserOnline = false
    socket.dispatch(hint)
    await Promise.resolve()
    assert.equal(warnings.mock.callCount(), 0)
    socket.isBrowserOnline = true
    socket.dispatch(hint)
    await Promise.resolve()
    socket.dispatch(hint)
    socket.stop()
    await Promise.resolve()
    assert.deepEqual(warnings.mock.calls.map(c => c.arguments), [['[socketCore] failed:', 'session sync']])
  })
})
