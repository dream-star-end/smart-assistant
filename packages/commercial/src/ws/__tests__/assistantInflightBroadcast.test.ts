import assert from 'node:assert/strict'
import * as http from 'node:http'
import { after, before, describe, test } from 'node:test'
import type { SysAssistantInflight } from '@openclaude/protocol'
import { WebSocket, WebSocketServer } from 'ws'
import { signAccess } from '../../auth/jwt.js'
import type { Logger } from '../../logging/logger.js'
import { broadcastToUser, syncGoalToContainers } from '../bridge/broadcastAndSessions.js'
import { BRIDGE_WS_PATH } from '../bridge/constants.js'
import { onContainerMessage } from '../bridge/outboundMessage.js'
import type { BridgeConnectionCtx, BridgeSharedState } from '../bridge/types.js'
import {
  createUserChatBridge,
  type ResolveContainerEndpoint,
  type UserChatBridgeDeps,
  type UserChatBridgeHandler,
} from '../userChatBridge.js'

const TEST_JWT_SECRET = 't'.repeat(32)

function makeFakeUserWs(opts: { readyState?: number } = {}): {
  ws: WebSocket
  sentFrames: Record<string, unknown>[]
} {
  const sentFrames: Record<string, unknown>[] = []
  const ws = {
    readyState: opts.readyState ?? WebSocket.OPEN,
    bufferedAmount: 0,
    send(payload: unknown, _opts?: unknown, cb?: (err?: Error) => void) {
      sentFrames.push(JSON.parse(String(payload)) as Record<string, unknown>)
      cb?.()
    },
    close() {},
  } as unknown as WebSocket
  return { ws, sentFrames }
}

function makeUnitBridgeEnv(args: {
  uid: bigint
  userDetached?: boolean
  userWsReadyState?: number
  uidToUserWs?: Map<string, Set<WebSocket>>
}) {
  const primary = makeFakeUserWs({ readyState: args.userWsReadyState })
  const uidToUserWs = args.uidToUserWs ?? new Map<string, Set<WebSocket>>()
  const uidKey = args.uid.toString()
  if (!uidToUserWs.has(uidKey)) uidToUserWs.set(uidKey, new Set())
  if (primary.ws.readyState === WebSocket.OPEN) {
    uidToUserWs.get(uidKey)!.add(primary.ws)
  }

  const ringStored: unknown[] = []
  const persistedFrames: unknown[] = []
  const warnLogs: Array<{ msg: string; meta?: unknown }> = []
  const logger: Logger = {
    trace() {},
    debug() {},
    info() {},
    warn(msg, meta) {
      warnLogs.push({ msg, meta })
    },
    error() {},
    child() {
      return logger
    },
  }

  const shared = {
    shuttingDown: false,
    log: logger,
    config: {
      maxFrameBytes: 4 * 1024 * 1024,
      maxBufferedBytes: 16 * 1024 * 1024,
    },
    deps: {
      persistOutboundFrame: async (input: unknown) => {
        persistedFrames.push(input)
      },
    },
    adapters: {
      handleTurnDispatchReceiptFromBridge: () => false,
    },
    metrics: {},
    outboundRing: {
      storeStamped: (...entry: unknown[]) => {
        ringStored.push(entry)
      },
    },
    browserHandoffObserver: { observeOutboundFrame: () => {} },
    uidToUserWs,
    openUserWsForSession: () => [],
    broadcastToUser: (uid: bigint, payload: unknown) =>
      broadcastToUser(shared as unknown as BridgeSharedState, uid, payload),
  } as unknown as BridgeSharedState

  const ctx = {
    uid: args.uid,
    containerId: 77,
    userRole: 'user',
    cleaned: false,
    userDetached: args.userDetached ?? false,
    loggedRejectedContainerIncident: false,
    bridgeLog: logger,
    endpoint: {},
    turnActiveUntil: 0,
    inFlightOutboundPersists: 0,
    bytesCU: 0,
    bufferedCU: 0,
    userWs: primary.ws,
    pendingAntigravityRelays: new Map(),
    pendingZcodeRelays: new Map(),
    pendingZcodeRequestIds: new Set(),
    activeCodexTurnsByPeer: new Map(),
    admittedDispatches: new Map(),
    enrichmentDispatches: new Map(),
    enrichmentDeadlineChecks: new WeakMap(),
    preparedEnrichmentFrames: new WeakMap(),
    pendingMigrationInstalls: new Map(),
    promptQueueDispatchCancellations: new Map(),
    cronOriginClaimWaiters: new Map(),
    refusedRecoveryJobs: new Map(),
    retainedOutboundPersistQueueKeys: new Set(),
    responseMilestoneTracker: { observe: () => {} },
    firstVisiblePersist: { begin: () => false, settle: () => {} },
    remoteUpstreamPerformanceTracker: { observeOutboundFrame: () => {}, cancel: () => {} },
    checkDrainComplete: () => {},
    cleanup: () => {},
    shared,
  } as unknown as BridgeConnectionCtx

  return {
    ctx,
    shared,
    primary,
    uidToUserWs,
    ringStored,
    persistedFrames,
    warnLogs,
  }
}

describe('goal sync fanout', () => {
  test('isolates closed or broken recipients, reports sync and callback failures, and never sends to other users', () => {
    const { shared, warnLogs } = makeUnitBridgeEnv({ uid: 42n })
    const closed = makeFakeUserWs({ readyState: WebSocket.CLOSED })
    const other = makeFakeUserWs()
    const open = makeFakeUserWs()
    const broken = makeFakeUserWs()
    broken.ws.send = () => { throw new Error('send failed') }
    const queued = makeFakeUserWs()
    queued.ws.send = ((_data: unknown, _opts: unknown, cb?: (err: Error) => void) => cb?.(new Error('flush failed'))) as WebSocket['send']
    const bridge = {
      ...shared,
      uidToContainerWs: new Map([
        ['42', new Set([closed.ws, broken.ws, queued.ws, open.ws])],
        ['99', new Set([other.ws])],
      ]),
    }
    const goal = { text: 'private goal' }
    assert.equal(syncGoalToContainers(bridge, 42n, goal), 2, 'count synchronously enqueued sends')
    assert.deepEqual(open.sentFrames, [{ type: 'inbound.goal_sync', goal }])
    assert.deepEqual(closed.sentFrames, [])
    assert.deepEqual(other.sentFrames, [])
    assert.equal(syncGoalToContainers(bridge, 42n, { ...goal, invalid: 1n }), 0)
    assert.deepEqual(warnLogs.map((entry) => entry.msg), [
      'user-chat-bridge: syncGoalToContainers send threw',
      'user-chat-bridge: syncGoalToContainers send error',
      'user-chat-bridge: syncGoalToContainers stringify failed',
    ])
    assert.doesNotMatch(JSON.stringify(warnLogs), /private goal/)
  })
})

describe('OCV5-1266 sys.assistant_inflight cross-tab broadcast (unit)', () => {
  test('broadcasts once to all active tabs of ctx.uid without forwarding a duplicate via forwardCommittedFrame', () => {
    const uidToUserWs = new Map<string, Set<WebSocket>>()
    const tab2 = makeFakeUserWs()
    const tabClosed = makeFakeUserWs({ readyState: WebSocket.CLOSED })
    const otherTenantTab = makeFakeUserWs()
    uidToUserWs.set('42', new Set([tab2.ws, tabClosed.ws]))
    uidToUserWs.set('99', new Set([otherTenantTab.ws]))

    const env = makeUnitBridgeEnv({ uid: 42n, uidToUserWs })

    onContainerMessage(
      env.ctx,
      Buffer.from(
        JSON.stringify({
          type: 'sys.assistant_inflight',
          reason: 'worker_started',
          jobId: 'job-abc',
          updatedAt: 1700000000123,
          frameSeq: 7,
          sessionKey: 'agent:main:webchat:dm:sess-1',
        }),
        'utf8',
      ),
      false,
    )

    assert.equal(env.primary.sentFrames.length, 1, 'primary userWs must receive exactly once (no double forward)')
    assert.equal(tab2.sentFrames.length, 1, 'second active tab must receive broadcast')
    assert.equal(tabClosed.sentFrames.length, 0, 'closed tab must not receive broadcast')
    assert.equal(otherTenantTab.sentFrames.length, 0, 'other tenant must never receive broadcast')
    assert.deepEqual(env.primary.sentFrames[0], {
      type: 'sys.assistant_inflight',
      reason: 'worker_started',
      jobId: 'job-abc',
      updatedAt: 1700000000123,
    })
    assert.deepEqual(tab2.sentFrames[0], env.primary.sentFrames[0])
    assert.equal(env.persistedFrames.length, 0, 'sys.assistant_inflight must not enter durable outbound persistence')
    assert.equal(env.ringStored.length, 0, 'sys.assistant_inflight must not enter outbound ring')
  })

  test('detached primary ctx still broadcasts to surviving tabs of the same tenant', () => {
    const uidToUserWs = new Map<string, Set<WebSocket>>()
    const survivingTab = makeFakeUserWs()
    uidToUserWs.set('42', new Set([survivingTab.ws]))

    const env = makeUnitBridgeEnv({
      uid: 42n,
      userDetached: true,
      userWsReadyState: WebSocket.CLOSED,
      uidToUserWs,
    })

    onContainerMessage(
      env.ctx,
      Buffer.from(
        JSON.stringify({
          type: 'sys.assistant_inflight',
          reason: 'milestone',
          jobId: 'job-detached',
          updatedAt: 1700000000999,
        }),
        'utf8',
      ),
      false,
    )

    assert.equal(env.primary.sentFrames.length, 0)
    assert.deepEqual(survivingTab.sentFrames, [
      {
        type: 'sys.assistant_inflight',
        reason: 'milestone',
        jobId: 'job-detached',
        updatedAt: 1700000000999,
      },
    ])
  })

  test('sanitizes fields (truncates reason/jobId, drops forged userId/extra keys, fills missing/non-finite updatedAt) and enforces tenant isolation', () => {
    const uidToUserWs = new Map<string, Set<WebSocket>>()
    const otherTenantTab = makeFakeUserWs()
    uidToUserWs.set('999', new Set([otherTenantTab.ws]))
    const env = makeUnitBridgeEnv({ uid: 42n, uidToUserWs })

    const beforeMs = Date.now()
    onContainerMessage(
      env.ctx,
      Buffer.from(
        JSON.stringify({
          type: 'sys.assistant_inflight',
          reason: 'r'.repeat(100),
          jobId: 'j'.repeat(200),
          updatedAt: 'not-a-number',
          userId: '999',
          uid: '999',
          sessionId: 'sess-other',
          peer: { id: 'sess-other', kind: 'dm' },
          extra: { injected: true },
        }),
        'utf8',
      ),
      false,
    )
    const afterMs = Date.now()

    assert.equal(otherTenantTab.sentFrames.length, 0, 'forged userId must not route to other tenant')
    assert.equal(env.primary.sentFrames.length, 1)
    const received = env.primary.sentFrames[0] as SysAssistantInflight & Record<string, unknown>
    assert.deepEqual(Object.keys(received).sort(), ['jobId', 'reason', 'type', 'updatedAt'])
    assert.equal(received.type, 'sys.assistant_inflight')
    assert.equal(received.reason, 'r'.repeat(64))
    assert.equal(received.jobId, 'j'.repeat(128))
    assert.equal(typeof received.updatedAt, 'number')
    assert.ok(received.updatedAt >= beforeMs && received.updatedAt <= afterMs)

    onContainerMessage(
      env.ctx,
      Buffer.from(
        JSON.stringify({
          type: 'sys.assistant_inflight',
          reason: 123,
          jobId: { bad: true },
          updatedAt: null,
          userId: '999',
        }),
        'utf8',
      ),
      false,
    )
    assert.equal(env.primary.sentFrames.length, 2)
    const receivedInvalidTypes = env.primary.sentFrames[1]!
    assert.deepEqual(Object.keys(receivedInvalidTypes).sort(), ['type', 'updatedAt'])
    assert.equal(typeof receivedInvalidTypes.updatedAt, 'number')
    assert.equal(otherTenantTab.sentFrames.length, 0)
  })

  test('blocks binary or unicode-escaped sys.assistant_inflight bypasses and does not interfere with sys.studio_event or outbound.* frames', () => {
    const env = makeUnitBridgeEnv({ uid: 42n })

    // Binary bypass attempt must be blocked by MASTER_ONLY_FRAME_TYPES
    onContainerMessage(
      env.ctx,
      Buffer.from(JSON.stringify({ type: 'sys.assistant_inflight', userId: '999', updatedAt: 1 })),
      true,
    )
    // Unicode-escaped bypass attempt must also be blocked by MASTER_ONLY_FRAME_TYPES
    onContainerMessage(
      env.ctx,
      Buffer.from(
        JSON.stringify({ type: 'sys.assistant_inflight', userId: '999', updatedAt: 1 }).replace(
          'sys.assistant_inflight',
          'sys.\\u0061ssistant_inflight',
        ),
        'utf8',
      ),
      false,
    )
    // Container-authored sys.studio_event must remain rejected
    onContainerMessage(
      env.ctx,
      Buffer.from(
        JSON.stringify({
          type: 'sys.studio_event',
          projectId: '1',
          status: 'done',
          event: { id: '9', type: 'compose.done', ts: '2026-12-13T00:00:00.000Z', message: 'forged' },
        }),
        'utf8',
      ),
      false,
    )
    assert.equal(env.primary.sentFrames.length, 0)
    assert.ok(env.warnLogs.length >= 1)

    // outbound.message mentioning "sys.assistant_inflight" in text must still pass through
    onContainerMessage(
      env.ctx,
      Buffer.from(
        JSON.stringify({
          type: 'outbound.message',
          peer: { id: 'sess-1', kind: 'dm' },
          isFinal: true,
          blocks: [{ kind: 'text', text: 'Literal "sys.assistant_inflight" mention in reply' }],
        }),
        'utf8',
      ),
      false,
    )
    // outbound.turn_status must still pass through
    onContainerMessage(
      env.ctx,
      Buffer.from(
        JSON.stringify({
          type: 'outbound.turn_status',
          peer: { id: 'sess-1', kind: 'dm' },
          status: 'running',
        }),
        'utf8',
      ),
      false,
    )

    assert.equal(env.primary.sentFrames.length, 2)
    assert.equal(env.primary.sentFrames[0]?.type, 'outbound.message')
    assert.equal(env.primary.sentFrames[1]?.type, 'outbound.turn_status')
  })
})

describe('OCV5-1266 sys.assistant_inflight over real ContainerLink multi-tab WS', () => {
  const ENV_KEYS = ['DRAIN_BILLING_MS', 'OC_DISPATCH_DRAIN_MS', 'OC_CONTAINER_LINK'] as const
  const saved = new Map<string, string | undefined>()

  before(() => {
    for (const key of ENV_KEYS) saved.set(key, process.env[key])
    process.env.DRAIN_BILLING_MS = '50'
    process.env.OC_DISPATCH_DRAIN_MS = '100'
    process.env.OC_CONTAINER_LINK = '1'
  })

  after(() => {
    for (const key of ENV_KEYS) {
      const prev = saved.get(key)
      if (prev === undefined) delete process.env[key]
      else process.env[key] = prev
    }
  })

  async function waitFor(cond: () => boolean, timeoutMs = 3000): Promise<void> {
    const deadline = Date.now() + timeoutMs
    while (!cond()) {
      if (Date.now() > deadline) throw new Error('waitFor timeout')
      await new Promise<void>((r) => setTimeout(r, 20))
    }
  }

  async function waitClose(ws: WebSocket): Promise<void> {
    if (ws.readyState === WebSocket.CLOSED) return
    await new Promise<void>((resolve) => ws.once('close', () => resolve()))
  }

  function buildContainerLinkDeps(opts: {
    row: Record<string, unknown>
    resolve: ResolveContainerEndpoint
    persisted: number[]
  }): UserChatBridgeDeps {
    const runQuery = async (sql: unknown, params?: unknown[]) => {
      const text = typeof sql === 'string' ? sql : String((sql as { text?: unknown })?.text ?? '')
      if (/SELECT status FROM users WHERE id/.test(text)) {
        return { rows: [{ status: 'active' }], rowCount: 1 }
      }
      if (/session-snapshot-owner/.test(text)) {
        return { rows: [{ as_of: String(Date.now()) }], rowCount: 1 }
      }
      if (/FROM turn_dispatches/.test(text) && /client_message_id/.test(text)) {
        const match =
          params?.[2] === opts.row.client_message_id ||
          ['admitted', 'accepted', 'rejecting'].includes(String(opts.row.status))
        return match ? { rows: [opts.row], rowCount: 1 } : { rows: [], rowCount: 0 }
      }
      return { rows: [], rowCount: 0 }
    }
    return {
      jwtSecret: TEST_JWT_SECRET,
      resolveContainerEndpoint: opts.resolve,
      containerLinkEnabled: true,
      containerLinkHeartbeatMs: 60_000,
      containerConnectTimeoutMs: 1500,
      heartbeatIntervalMs: 0,
      activityKeepaliveIntervalMs: 0,
      persistOutboundFrame: async (input) => {
        opts.persisted.push(input.frameSeq)
      },
      pgPool: {
        async connect() {
          return { query: runQuery, release() {} }
        },
        query: runQuery,
      } as unknown as UserChatBridgeDeps['pgPool'],
      preCheckRedis: {
        async atomicReserve() {
          return { ok: true as const, locked: 0n, needed: 0n }
        },
        async releaseReservation() {
          return true
        },
      } as unknown as UserChatBridgeDeps['preCheckRedis'],
      pricing: {
        get() {
          return null
        },
      } as unknown as UserChatBridgeDeps['pricing'],
    }
  }

  test('broadcasts sanitized sys.assistant_inflight to all tabs of the owning user across ContainerLink, survives first-tab detach, isolates other users, and preserves studio/outbound frames', async () => {
    const SESSION = 'sess-inflight-e2e'
    const CMID = 'cm-inflight-e2e'
    const persisted: number[] = []
    const containerSeen: Record<string, unknown>[] = []
    const containerSocketsByPort = new Map<number, WebSocket[]>()

    const startMockContainer = async () => {
      const wss = new WebSocketServer({ host: '127.0.0.1', port: 0 })
      await new Promise<void>((r) => wss.once('listening', () => r()))
      const port = (wss.address() as { port: number }).port
      const sockets: WebSocket[] = []
      containerSocketsByPort.set(port, sockets)
      wss.on('connection', (ws) => {
        sockets.push(ws)
        ws.on('message', (data) => {
          try {
            containerSeen.push(JSON.parse(String(data)) as Record<string, unknown>)
          } catch {
            /* ignore non-JSON test frames */
          }
        })
      })
      return { wss, port, sockets }
    }

    const containerA = await startMockContainer()
    const containerB = await startMockContainer()

    const row = {
      user_id: '1207',
      session_id: SESSION,
      client_message_id: CMID,
      dispatch_id: 'dispatch-inflight-1',
      attempt_no: 1,
      status: 'accepted',
      outcome: null,
      agent_container_id: '77',
      lease_epoch: '1',
      admitted_at: new Date(),
      terminal_at: null,
    }

    const bridge: UserChatBridgeHandler = createUserChatBridge(
      buildContainerLinkDeps({
        row,
        persisted,
        resolve: async (uid) =>
          uid === 1207n
            ? { host: '127.0.0.1', port: containerA.port, containerId: 77 }
            : { host: '127.0.0.1', port: containerB.port, containerId: 78 },
      }),
    )

    const gateway = http.createServer((_, res) => res.end())
    gateway.on('upgrade', (req, socket, head) => {
      if (!bridge.handleUpgrade(req, socket, head)) socket.destroy()
    })
    await new Promise<void>((r) => gateway.listen(0, '127.0.0.1', () => r()))
    const gatewayPort = (gateway.address() as { port: number }).port

    const openTab = async (uid: string) => {
      const jwt = await signAccess({ sub: uid, role: 'user' }, TEST_JWT_SECRET)
      const ws = new WebSocket(`ws://127.0.0.1:${gatewayPort}${BRIDGE_WS_PATH}`, [
        'bearer',
        jwt.token,
      ])
      const frames: Record<string, unknown>[] = []
      ws.on('message', (data) => {
        try {
          frames.push(JSON.parse(String(data)) as Record<string, unknown>)
        } catch {
          /* ignore non-JSON test frames */
        }
      })
      await new Promise<void>((r) => ws.once('open', () => r()))
      return { ws, frames }
    }

    try {
      const tab1 = await openTab('1207')
      const tab2 = await openTab('1207')
      const otherTenant = await openTab('1208')

      await waitFor(
        () =>
          containerA.sockets.length === 1 &&
          containerB.sockets.length === 1 &&
          bridge.containerLinkSnapshots!().some((s) => s.uid === '1207' && s.subscribers === 2),
      )

      const linkSocketA = containerA.sockets[0]!

      // Send sys.assistant_inflight BEFORE tab2 subscribes to any chat session via inbound.hello
      linkSocketA.send(
        JSON.stringify({
          type: 'sys.assistant_inflight',
          reason: 'x'.repeat(90),
          jobId: 'job-'.padEnd(150, '9'),
          updatedAt: 1700000005000,
          userId: '1208',
          extraField: 'should-strip',
        }),
      )

      // Container-forged sys.studio_event must still be blocked
      linkSocketA.send(
        JSON.stringify({
          type: 'sys.studio_event',
          projectId: '1',
          status: 'done',
          event: { id: '9', type: 'compose.done', ts: '2026-12-13T00:00:00.000Z', message: 'forged' },
        }),
      )

      await waitFor(
        () =>
          tab1.frames.some((f) => f.type === 'sys.assistant_inflight') &&
          tab2.frames.some((f) => f.type === 'sys.assistant_inflight'),
      )
      await new Promise<void>((r) => setTimeout(r, 80))

      const tab1Inflight = tab1.frames.filter((f) => f.type === 'sys.assistant_inflight')
      const tab2Inflight = tab2.frames.filter((f) => f.type === 'sys.assistant_inflight')
      assert.equal(tab1Inflight.length, 1, 'tab1 must receive sys.assistant_inflight exactly once')
      assert.equal(tab2Inflight.length, 1, 'tab2 must receive sys.assistant_inflight exactly once')
      assert.deepEqual(tab1Inflight[0], {
        type: 'sys.assistant_inflight',
        reason: 'x'.repeat(64),
        jobId: 'job-'.padEnd(128, '9'),
        updatedAt: 1700000005000,
      })
      assert.deepEqual(tab2Inflight[0], tab1Inflight[0])
      assert.equal(
        otherTenant.frames.filter((f) => f.type === 'sys.assistant_inflight').length,
        0,
        'other tenant 1208 must never receive 1207 sys.assistant_inflight',
      )
      assert.equal(
        tab1.frames.some((f) => f.type === 'sys.studio_event'),
        false,
        'forged sys.studio_event must remain blocked',
      )

      // Verify normal outbound.turn_status and outbound.message still fan out to hello-subscribed tabs
      const hello = JSON.stringify({
        type: 'inbound.hello',
        peers: [{ peerId: SESSION, agentId: 'main', lastFrameSeq: 999 }],
      })
      tab1.ws.send(hello)
      tab2.ws.send(hello)
      await waitFor(
        () => containerSeen.filter((f) => f.type === 'inbound.hello').length === 2,
      )

      linkSocketA.send(
        JSON.stringify({
          type: 'outbound.turn_status',
          peer: { id: SESSION, kind: 'dm' },
          status: null,
          marker: 'e2e-turn-status',
        }),
      )
      linkSocketA.send(
        JSON.stringify({
          type: 'outbound.message',
          sessionKey: `agent:main:webchat:dm:${SESSION}`,
          frameSeq: 1,
          peer: { id: SESSION, kind: 'dm' },
          clientMessageId: CMID,
          isFinal: false,
          blocks: [{ kind: 'text', text: 'reply mentioning "sys.assistant_inflight"' }],
        }),
      )

      await waitFor(
        () =>
          persisted.includes(1) &&
          tab1.frames.some((f) => f.marker === 'e2e-turn-status') &&
          tab2.frames.some((f) => f.marker === 'e2e-turn-status') &&
          tab1.frames.some((f) => f.frameSeq === 1) &&
          tab2.frames.some((f) => f.frameSeq === 1),
      )

      // Close first tab (detached while open dispatch stream holds ContainerLink) and emit again
      tab1.ws.close()
      await waitClose(tab1.ws)
      await waitFor(
        () => bridge.containerLinkSnapshots!().some((s) => s.uid === '1207' && s.subscribers === 1),
      )

      linkSocketA.send(
        JSON.stringify({
          type: 'sys.assistant_inflight',
          reason: 'worker_terminal',
          jobId: 'job-after-detach',
          updatedAt: 1700000006000,
        }),
      )

      await waitFor(() =>
        tab2.frames.some(
          (f) => f.type === 'sys.assistant_inflight' && f.jobId === 'job-after-detach',
        ),
      )

      tab2.ws.close()
      otherTenant.ws.close()
      await Promise.all([waitClose(tab2.ws), waitClose(otherTenant.ws)])
    } finally {
      await bridge.shutdown()
      for (const sockets of containerSocketsByPort.values()) {
        for (const s of sockets) s.terminate()
      }
      await new Promise<void>((r) => containerA.wss.close(() => r()))
      await new Promise<void>((r) => containerB.wss.close(() => r()))
      await new Promise<void>((r) => gateway.close(() => r()))
    }
  })
})
