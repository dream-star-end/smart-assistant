import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import type {
  HttpRequestInitLike,
  HttpResponseLike,
  RuntimeEnvAdapter,
  RuntimeLifecycleEvent,
  WebSocketLike,
} from '../adapters'
import {
  KEEPALIVE_INTERVAL_MS,
  PROBE_TIMEOUT_KEEPALIVE_MS,
  PROBE_TIMEOUT_VISIBILITY_MS,
  VISIBILITY_PROBE_GRACE_AFTER_OPEN_MS,
  VISIBILITY_RECONNECT_COOLDOWN_MS,
} from '../chat/pure'
import { SNAPSHOT_ACK_TIMEOUT_MS, type SessionSnapshot } from '../chat/sessionSnapshot'
import { ChatSocketCore } from '../chat/socketCore/chatSocketCore'
import {
  WS_CLOSE_CODE_CONNECT_TIMEOUT,
  WS_CONNECT_HANDSHAKE_TIMEOUT_MS,
  WS_STALE_CONNECTING_VISIBILITY_MS,
} from '../chat/socketCore/connectionSelfHeal'
import type { ChatSocketHostAdapter } from '../chat/socketCore/types'
import type { RefreshOutcome } from '../types'

class ControlledSocket implements WebSocketLike {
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
    private readonly opts: { ignoreClose?: boolean; deferClose?: boolean } = {},
  ) {}

  send(data: string): void {
    this.sent.push(data)
  }

  close(code?: number, reason?: string): void {
    this.closedWith = { code, reason }
    if (this.opts.ignoreClose) return
    if (this.opts.deferClose) {
      this.readyState = 2
      return
    }
    this.readyState = 3
    this.onclose?.({ code, reason, wasClean: true })
  }

  flushDeferredClose(): void {
    this.readyState = 3
    this.onclose?.({
      code: this.closedWith?.code ?? 1006,
      reason: this.closedWith?.reason ?? '',
      wasClean: false,
    })
  }

  open(): void {
    this.readyState = 1
    this.onopen?.({})
  }

  receive(frame: unknown): void {
    this.onmessage?.({ data: JSON.stringify(frame) })
  }
}

interface HarnessOptions {
  initialToken?: string
  initialEpoch?: number
  openWebSocket?: (url: string, protocols: string[], attempt: number) => WebSocketLike | null
  resolveWsUrl?: () => string | null
  silentRefresh?: (expectedEpoch: number) => Promise<RefreshOutcome>
  readSessionSnapshot?: (sessId: string) => Promise<SessionSnapshot | null>
  ignoreCloseOnFirst?: boolean
}

function createSelfHealHarness(opts: HarnessOptions = {}) {
  let online = true
  let background = false
  let token = opts.initialToken ?? 'jwt-initial'
  let authEpoch = opts.initialEpoch ?? 1
  let openAttempts = 0
  let authExpiredCalls: number[] = []
  const sockets: ControlledSocket[] = []
  const bgListeners = new Set<(bg: boolean) => void>()
  const netListeners = new Set<(on: boolean) => void>()
  const lifeListeners = new Map<RuntimeLifecycleEvent, Set<() => void>>()

  const runtimeEnv: RuntimeEnvAdapter = {
    clientKind: 'web',
    clientVersion: '1.0.0-test',
    isBackground: () => background,
    isOnline: () => online,
    createWebSocket: (url, protocols) => {
      const attempt = ++openAttempts
      const sock = new ControlledSocket(url, protocols, {
        ignoreClose: opts.ignoreCloseOnFirst === true && attempt === 1,
      })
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

  let customResolveUrl = opts.resolveWsUrl ?? (() => 'wss://unit.openclaude.test/ws/user-chat-bridge')

  const host: ChatSocketHostAdapter = {
    runtimeEnv,
    resolveWsUrl: () => customResolveUrl(),
    ...(opts.openWebSocket
      ? {
          openWebSocket: (url: string, protocols: string[]) => {
            const attempt = ++openAttempts
            const result = opts.openWebSocket!(url, protocols, attempt)
            if (result instanceof ControlledSocket) sockets.push(result)
            return result
          },
        }
      : {}),
  }

  const socket = new ChatSocketCore({
    getToken: () => token,
    getAuthEpoch: () => authEpoch,
    silentRefresh:
      opts.silentRefresh ??
      (async (epoch) => ({ kind: 'transient', epoch, retryAfterMs: 500 })),
    onAuthExpired: (epoch) => {
      authExpiredCalls.push(epoch)
    },
    ...(opts.readSessionSnapshot
      ? { readSessionSnapshot: (sessId) => opts.readSessionSnapshot!(sessId) }
      : {}),
    defaultAgentId: 'main',
    host,
  })

  return {
    socket,
    sockets,
    authExpiredCalls,
    getOpenAttempts: () => openAttempts,
    setToken(next: string) {
      token = next
    },
    setAuthEpoch(next: number) {
      authEpoch = next
    },
    setResolveWsUrl(fn: () => string | null) {
      customResolveUrl = fn
    },
    /** Change host online flag silently without firing an `online`/`offline` DOM event. */
    setHostOnlineSilent(next: boolean) {
      online = next
    },
    setOnline(next: boolean) {
      online = next
      for (const cb of netListeners) cb(next)
    },
    setBackground(next: boolean) {
      background = next
      for (const cb of bgListeners) cb(next)
    },
  }
}

describe('WS connection self-heal (OCP-06 zero-abandonment)', () => {
  it('bounds stuck CONNECTING handshake with watchdog timeout and recovers even when ws.close() never fires onclose', (t) => {
    t.mock.timers.enable({ apis: ['setTimeout', 'setInterval', 'Date'], now: 100_000 })
    const h = createSelfHealHarness({ ignoreCloseOnFirst: true })
    try {
      h.socket.start()
      h.socket.setGateReady(true)
      assert.equal(h.sockets.length, 1)
      const hung = h.sockets[0]!
      assert.equal(hung.readyState, 0)

      // Still connecting just before handshake deadline: no premature teardown
      t.mock.timers.tick(WS_CONNECT_HANDSHAKE_TIMEOUT_MS - 1)
      assert.equal(hung.closedWith, null)
      assert.equal(h.sockets.length, 1)

      // At handshake timeout: force-closes hung socket, clears ctx.ws, arms backoff reconnect
      t.mock.timers.tick(1)
      assert.deepEqual(hung.closedWith, {
        code: WS_CLOSE_CODE_CONNECT_TIMEOUT,
        reason: 'connect handshake timeout',
      })
      assert.equal(h.socket.ws, null)
      assert.notEqual(h.socket.reconnectTimer, null)

      // Even a late onopen from the detached hung socket must be ignored
      hung.open()
      assert.equal(h.socket.ws, null)

      // Backoff fires (attempt 0 => 2000..3000ms) -> creates replacement socket and connects
      t.mock.timers.tick(3_100)
      assert.equal(h.sockets.length, 2)
      const fresh = h.sockets[1]!
      fresh.open()
      assert.equal(h.socket.statusCls, 'connected')
    } finally {
      h.socket.stop()
    }
  })

  it('rebuilds stale CONNECTING socket on tab visible while preserving freshly started handshakes', (t) => {
    t.mock.timers.enable({ apis: ['setTimeout', 'setInterval', 'Date'], now: 200_000 })
    const h = createSelfHealHarness()
    try {
      h.socket.start()
      h.socket.setGateReady(true)
      assert.equal(h.sockets.length, 1)
      const first = h.sockets[0]!

      // Immediate visibility event on a fresh CONNECTING socket must NOT churn it
      t.mock.timers.tick(WS_STALE_CONNECTING_VISIBILITY_MS - 1_000)
      h.socket.notifyTabVisible()
      assert.equal(h.sockets.length, 1)
      assert.equal(first.closedWith, null)

      // Once CONNECTING exceeds stale threshold, foreground resume force-rebuilds immediately
      t.mock.timers.tick(1_500)
      h.socket.notifyTabVisible()
      assert.equal(h.sockets[0]!.closedWith?.reason, 'visibility stale connecting')
      assert.equal(h.sockets.length, 2)
      h.sockets[1]!.open()
      assert.equal(h.socket.statusCls, 'connected')
    } finally {
      h.socket.stop()
    }
  })

  it('re-probes host online state on tab visible when browser missed the online event after wake', (t) => {
    t.mock.timers.enable({ apis: ['setTimeout', 'setInterval', 'Date'], now: 300_000 })
    const h = createSelfHealHarness()
    try {
      h.socket.start()
      h.socket.setGateReady(true)
      const first = h.sockets[0]!
      first.open()

      // Device emits offline while open, then socket drops within grace -> latches offline
      h.setOnline(false)
      first.close(1006, 'sleep')
      assert.equal(h.socket.isBrowserOnline, false)
      assert.equal(h.socket.statusLabel, '离线')

      // Still genuinely offline -> tab visible must respect offline state
      h.socket.notifyTabVisible()
      assert.equal(h.socket.isBrowserOnline, false)
      assert.equal(h.sockets.length, 1)

      // Device wakes online WITHOUT firing an `online` event
      h.setHostOnlineSilent(true)
      h.socket.notifyTabVisible()
      assert.equal(h.socket.isBrowserOnline, true)
      assert.equal(h.sockets.length, 2)
      h.sockets[1]!.open()
      assert.equal(h.socket.statusCls, 'connected')
    } finally {
      h.socket.stop()
    }
  })

  it('preserves reconnectTimer when notifyTabVisible returns early and only clears timer after socket creation', (t) => {
    t.mock.timers.enable({ apis: ['setTimeout', 'setInterval', 'Date'], now: 400_000 })
    const h = createSelfHealHarness()
    try {
      h.socket.start()
      h.socket.setGateReady(true)
      const first = h.sockets[0]!
      first.open()
      first.close(1006, 'drop')
      assert.notEqual(h.socket.reconnectTimer, null)

      // Temporarily resolveWsUrl returns null -> notifyTabVisible must NOT wipe existing reconnectTimer
      h.setResolveWsUrl(() => null)
      h.socket.notifyTabVisible()
      assert.notEqual(h.socket.reconnectTimer, null)

      // URL recovers -> scheduled reconnectTimer still fires and rebuilds the connection
      h.setResolveWsUrl(() => 'wss://unit.openclaude.test/ws/user-chat-bridge')
      t.mock.timers.tick(3_100)
      assert.equal(h.sockets.length, 2)
      assert.equal(h.socket.reconnectTimer, null)
      h.sockets[1]!.open()
      assert.equal(h.socket.statusCls, 'connected')
    } finally {
      h.socket.stop()
    }
  })

  it('schedules backoff reconnect when instantiateHostSocket throws or returns null (never abandons)', (t) => {
    t.mock.timers.enable({ apis: ['setTimeout', 'setInterval', 'Date'], now: 500_000 })
    const h = createSelfHealHarness({
      openWebSocket: (url, protocols, attempt) => {
        if (attempt === 1) throw new Error('network stack busy')
        if (attempt === 2) return null
        return new ControlledSocket(url, protocols)
      },
    })
    try {
      h.socket.start()
      h.socket.setGateReady(true)
      assert.equal(h.getOpenAttempts(), 1)
      assert.notEqual(h.socket.reconnectTimer, null)

      // Attempt 1 failed (attempts=0->1, delay 2..3s); advance -> Attempt 2 returns null
      t.mock.timers.tick(3_100)
      assert.equal(h.getOpenAttempts(), 2)
      assert.notEqual(h.socket.reconnectTimer, null)

      // Attempt 2 returned null (attempts=1->2, delay 4..5s); advance -> Attempt 3 succeeds
      t.mock.timers.tick(5_100)
      assert.equal(h.getOpenAttempts(), 3)
      assert.equal(h.sockets.length, 1)
      h.sockets[0]!.open()
      assert.equal(h.socket.statusCls, 'connected')
    } finally {
      h.socket.stop()
    }
  })

  it('clears wsAuthRefreshInFlight when session auth epoch advances externally during 1008 recovery and reconnects', async (t) => {
    t.mock.timers.enable({ apis: ['setTimeout', 'setInterval', 'Date'], now: 600_000 })
    let resolveRefresh!: (outcome: RefreshOutcome) => void
    const h = createSelfHealHarness({
      silentRefresh: () =>
        new Promise<RefreshOutcome>((resolve) => {
          resolveRefresh = resolve
        }),
    })
    try {
      h.socket.start()
      h.socket.setGateReady(true)
      const first = h.sockets[0]!
      first.open()
      first.close(1008, 'expired')
      assert.equal(h.socket.wsAuthRefreshInFlight, true)

      // Parallel REST refresh advances session epoch & token without calling socket.bumpAuthEpoch()
      h.setAuthEpoch(2)
      h.setToken('jwt-rest-rotated')
      resolveRefresh({
        kind: 'success',
        epoch: 1,
        result: { accessToken: 'old', accessExp: 999, remember: true },
      })
      await Promise.resolve()
      await Promise.resolve()

      assert.equal(h.socket.wsAuthRefreshInFlight, false)
      assert.equal(h.sockets.length, 2)
      assert.deepEqual(h.sockets[1]!.protocols, ['bearer', 'jwt-rest-rotated'])
    } finally {
      h.socket.stop()
    }
  })

  it('schedules bounded backoff retry instead of abandoning when 1008 refresh returns stale', async (t) => {
    t.mock.timers.enable({ apis: ['setTimeout', 'setInterval', 'Date'], now: 700_000 })
    let refreshCalls = 0
    const h = createSelfHealHarness({
      silentRefresh: async (epoch) => {
        refreshCalls += 1
        return { kind: 'stale', epoch }
      },
    })
    try {
      h.socket.start()
      h.socket.setGateReady(true)
      const first = h.sockets[0]!
      first.open()
      first.close(1008, 'expired')
      await Promise.resolve()
      await Promise.resolve()

      assert.equal(refreshCalls, 1)
      assert.equal(h.socket.wsAuthRefreshInFlight, false)
      assert.notEqual(h.socket.reconnectTimer, null)
      assert.equal(h.sockets.length, 1)

      // Backoff elapses -> retries connect with refreshed token
      h.setToken('jwt-settled')
      t.mock.timers.tick(3_100)
      assert.equal(h.sockets.length, 2)
      assert.deepEqual(h.sockets[1]!.protocols, ['bearer', 'jwt-settled'])
      h.sockets[1]!.open()
      assert.equal(h.socket.statusCls, 'connected')
    } finally {
      h.socket.stop()
    }
  })

  it('triggers auth recovery when token is transiently missing while authenticated, but never when logged out', async (t) => {
    t.mock.timers.enable({ apis: ['setTimeout', 'setInterval', 'Date'], now: 800_000 })
    let refreshCalls = 0
    const h = createSelfHealHarness({
      initialToken: '',
      initialEpoch: -1,
      silentRefresh: async (epoch) => {
        refreshCalls += 1
        h.setToken('jwt-recovered')
        return {
          kind: 'success',
          epoch,
          result: { accessToken: 'jwt-recovered', accessExp: 999, remember: true },
        }
      },
    })
    try {
      h.socket.start()
      // Signed-out state (epoch < 0 or gate closed): missing token must NOT trigger silentRefresh
      h.socket.notifyTabVisible()
      assert.equal(refreshCalls, 0)

      // Authenticated & ready, but access token transiently absent -> triggers auth recovery -> connects
      h.setAuthEpoch(4)
      h.socket.setGateReady(true)
      await Promise.resolve()
      await Promise.resolve()
      assert.equal(refreshCalls, 1)
      assert.equal(h.sockets.length, 1)
      assert.deepEqual(h.sockets[0]!.protocols, ['bearer', 'jwt-recovered'])
    } finally {
      h.socket.stop()
    }
  })

  it('accelerates a pending slow keepalive ping to visibility timeout on foreground resume (dead and alive links)', (t) => {
    t.mock.timers.enable({ apis: ['setTimeout', 'setInterval', 'Date'], now: 900_000 })

    // Case A: Dead link — accelerated from 10s keepalive to 1.5s visibility close(4000)
    const dead = createSelfHealHarness()
    try {
      dead.socket.start()
      dead.socket.setGateReady(true)
      const ws = dead.sockets[0]!
      ws.open()

      // Advance to keepalive ping (30s > 10s open grace)
      t.mock.timers.tick(KEEPALIVE_INTERVAL_MS)
      const pingsBefore = ws.sent.filter((raw) => JSON.parse(raw).type === 'ping')
      assert.equal(pingsBefore.length, 1)
      assert.equal(dead.socket.pendingPing?.label, 'keepalive')

      // Tab returns visible 200ms later -> accelerates existing keepalive ping without sending a 2nd ping
      t.mock.timers.tick(200)
      dead.socket.notifyTabVisible()
      const pingsAfter = ws.sent.filter((raw) => JSON.parse(raw).type === 'ping')
      assert.equal(pingsAfter.length, 1)
      assert.equal(dead.socket.pendingPing?.label, 'visibility')

      // Just before 1.5s visibility timeout: still waiting
      t.mock.timers.tick(PROBE_TIMEOUT_VISIBILITY_MS - 1)
      assert.equal(ws.closedWith, null)

      // At 1.5s (well before the original 10s keepalive deadline!): closes with 4000 visibility ping timeout
      t.mock.timers.tick(1)
      assert.deepEqual(ws.closedWith, { code: 4000, reason: 'visibility ping timeout' })

      // Fast first reconnect (< 650ms) creates replacement socket immediately
      t.mock.timers.tick(650)
      assert.equal(dead.sockets.length, 2)
    } finally {
      dead.socket.stop()
    }

    // Case B: Alive link — pong for original keepalive ping id clears the accelerated visibility probe cleanly
    const alive = createSelfHealHarness()
    try {
      alive.socket.start()
      alive.socket.setGateReady(true)
      const ws = alive.sockets[0]!
      ws.open()

      t.mock.timers.tick(Math.max(KEEPALIVE_INTERVAL_MS, VISIBILITY_PROBE_GRACE_AFTER_OPEN_MS))
      const pingFrame = JSON.parse(ws.sent.find((raw) => JSON.parse(raw).type === 'ping')!) as { id: number }
      t.mock.timers.tick(200)
      alive.socket.notifyTabVisible()
      assert.equal(alive.socket.pendingPing?.label, 'visibility')

      // Pong arrives within 1.5s -> clears pendingPing, zero false disconnect
      t.mock.timers.tick(300)
      ws.receive({ type: 'pong', id: pingFrame.id })
      assert.equal(alive.socket.pendingPing, null)
      t.mock.timers.tick(PROBE_TIMEOUT_VISIBILITY_MS + 1_000)
      assert.equal(ws.closedWith, null)
    } finally {
      alive.socket.stop()
    }
  })

  it('prevents snapshot HTTP watchdog deadline starvation across repeated foreground visibility events', async (t) => {
    t.mock.timers.enable({ apis: ['setTimeout', 'setInterval', 'Date'], now: 1_000_000 })
    const fetched: string[] = []
    const h = createSelfHealHarness({
      readSessionSnapshot: async (sessId) => {
        fetched.push(sessId)
        return null
      },
    })
    try {
      h.socket.start()
      h.socket.ensureSession('sess-unacked', 'main')
      h.socket.setActiveSession('sess-unacked')
      h.socket.setGateReady(true)
      // Socket stays CONNECTING (no WS snapshot ack arrives)

      h.socket.notifyTabVisible() // arms deadline at +8000ms
      t.mock.timers.tick(3_000)
      h.socket.notifyTabVisible() // repeated focus/pageshow must NOT postpone deadline
      t.mock.timers.tick(3_000)
      h.socket.notifyTabVisible()
      assert.deepEqual(fetched, [])

      // Reaching original +8000ms fires HTTP snapshot fallback promptly instead of starving to +14000ms
      t.mock.timers.tick(SNAPSHOT_ACK_TIMEOUT_MS - 6_000)
      await Promise.resolve()
      assert.deepEqual(fetched, ['sess-unacked'])
    } finally {
      h.socket.stop()
    }
  })

  it('late onclose from a CLOSING prior socket does not cancel the replacement socket keepAliveTimer or pendingPing', (t) => {
    t.mock.timers.enable({ apis: ['setTimeout', 'setInterval', 'Date'], now: 200_000 })
    const created: ControlledSocket[] = []
    const h = createSelfHealHarness({
      openWebSocket: (url, protocols, attempt) => {
        const sock = new ControlledSocket(url, protocols, { deferClose: attempt === 1 })
        created.push(sock)
        return sock
      },
    })
    try {
      h.socket.start()
      h.socket.setGateReady(true)
      assert.equal(created.length, 1)
      const wsA = created[0]!
      wsA.open()

      // Advance past open grace so tab resume triggers visibility ping on wsA
      t.mock.timers.tick(VISIBILITY_PROBE_GRACE_AFTER_OPEN_MS + 100)
      h.socket.notifyTabVisible()
      // wsA fails to pong -> close(4000) puts wsA into CLOSING (readyState=2) without synchronous onclose
      t.mock.timers.tick(PROBE_TIMEOUT_VISIBILITY_MS)
      assert.equal(wsA.closedWith?.code, 4000)
      assert.equal(wsA.readyState, 2)

      // Foreground resume after cooldown creates replacement wsB and installs wsB's keepAliveTimer
      t.mock.timers.tick(VISIBILITY_RECONNECT_COOLDOWN_MS + 100)
      h.socket.notifyTabVisible()
      assert.equal(created.length, 2)
      const wsB = created[1]!
      wsB.open()

      // Late asynchronous onclose arrives from old wsA AFTER wsB is active
      wsA.flushDeferredClose()
      assert.equal(wsB.closedWith, null)
      assert.equal(created.length, 2)

      // wsB's periodic keepAliveTimer MUST remain intact and emit a ping after KEEPALIVE_INTERVAL_MS
      const pingsBefore = wsB.sent.filter((raw) => raw.includes('"type":"ping"')).length
      t.mock.timers.tick(KEEPALIVE_INTERVAL_MS)
      const pingsAfter = wsB.sent.filter((raw) => raw.includes('"type":"ping"')).length
      assert.equal(pingsAfter, pingsBefore + 1)

      // A second late onclose from wsA while wsB has an in-flight pendingPing must not clear wsB's ping timeout
      wsA.flushDeferredClose()
      t.mock.timers.tick(PROBE_TIMEOUT_KEEPALIVE_MS)
      const wsBClosed = wsB.closedWith as { code?: number; reason?: string } | null
      assert.equal(wsBClosed?.code, 4001)
    } finally {
      h.socket.stop()
    }
  })
})
