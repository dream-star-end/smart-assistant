import assert from 'node:assert/strict'
import { createServer } from 'node:net'
import { test } from 'node:test'
import { WebSocket, WebSocketServer } from 'ws'
import type { Queryable } from '../../dispatch/turnDispatchStore.js'
import { ContainerLinkRegistry } from '../containerLink.js'
import {
  DEFAULT_REBUILD_OPEN_TIMEOUT_MS,
  DEFAULT_REBUILD_READINESS_BUDGET_MS,
  rebuildContainerLink,
} from '../containerLinkRebuild.js'
import type { UserChatBridgeDeps } from '../userChatBridge.js'

const emptyPool = {
  query: async () => ({ rows: [] }),
} as unknown as Queryable

const carrier = { uid: '42', containerId: 7461 }

async function reserveUnusedPort(): Promise<number> {
  const srv = createServer()
  await new Promise<void>((resolve, reject) => {
    srv.once('error', reject)
    srv.listen(0, '127.0.0.1', () => resolve())
  })
  const port = (srv.address() as { port: number }).port
  await new Promise<void>((resolve) => srv.close(() => resolve()))
  return port
}

function makeDeps(overrides: Partial<UserChatBridgeDeps> = {}): UserChatBridgeDeps {
  return {
    jwtSecret: 'test-secret-32-bytes-minimum-len',
    resolveContainerEndpoint: async () => {
      throw new Error('must not provision during rebuild')
    },
    ...overrides,
  }
}

test('default rebuild readiness and open budgets cover 4.2-12.8s container cold-start window', () => {
  assert.ok(DEFAULT_REBUILD_READINESS_BUDGET_MS >= 15_000)
  assert.ok(DEFAULT_REBUILD_OPEN_TIMEOUT_MS >= 15_000)
})

test('cold-start container waits through ECONNREFUSED until port listens, without WS transport error noise', async () => {
  const port = await reserveUnusedPort()
  const warnings: Array<{ message: string; fields?: Record<string, unknown> }> = []
  const infos: Array<{ message: string; fields?: Record<string, unknown> }> = []
  const links = new ContainerLinkRegistry(emptyPool, {
    warn: (message, fields) => warnings.push({ message, fields }),
    info: (message, fields) => infos.push({ message, fields }),
  })
  const receivedFrames: Array<Record<string, unknown>> = []
  let wss: WebSocketServer | null = null
  const sockets: WebSocket[] = []

  // Simulate a newly rebuilt container whose gateway binds after ~220ms.
  const delayedBind = setTimeout(() => {
    wss = new WebSocketServer({ host: '127.0.0.1', port })
    wss.on('connection', (ws) => {
      sockets.push(ws)
      ws.on('message', (data) => {
        receivedFrames.push(JSON.parse(String(data)) as Record<string, unknown>)
      })
    })
  }, 220)

  const ac = new AbortController()
  try {
    const result = await rebuildContainerLink({
      carrier,
      rows: [
        {
          sessionId: 'sess-1',
          clientMessageId: 'msg-1',
          agentId: 'main',
          dispatchId: 'disp-1',
          attemptNo: 1,
          leaseEpoch: 1,
        },
      ],
      signal: ac.signal,
      links,
      deps: makeDeps({
        resolveContainerLinkEndpoint: async () => ({
          host: '127.0.0.1',
          port,
          containerId: carrier.containerId,
        }),
      }),
      maxFrameBytes: 1024 * 1024,
      start: async () => {},
      readinessBudgetMs: 3_000,
      probeBackoffMs: [40, 60, 80],
    })
    assert.equal(result, 'rebuilt')
    assert.equal(
      warnings.filter((w) => w.message === 'container-link: transport error').length,
      0,
      `expected zero WS ECONNREFUSED transport errors, got ${JSON.stringify(warnings)}`,
    )
    const end = Date.now() + 1_000
    while (receivedFrames.length === 0 && Date.now() < end) {
      await new Promise((r) => setTimeout(r, 15))
    }
    assert.equal(receivedFrames.length, 1)
    assert.equal(receivedFrames[0]?.type, 'inbound.hello')
  } finally {
    clearTimeout(delayedBind)
    await links.shutdown()
    for (const s of sockets) s.terminate()
    if (wss) await new Promise<void>((resolve) => wss!.close(() => resolve()))
  }
})

test('transport ECONNREFUSED firing during async input.start() fails fast instead of hanging until 5s timeout', async () => {
  const closedPort = await reserveUnusedPort()
  const links = new ContainerLinkRegistry(emptyPool, null, { dialTimeoutMs: 5_000 })
  const ac = new AbortController()
  const startedAt = Date.now()
  try {
    await assert.rejects(
      () =>
        rebuildContainerLink({
          carrier,
          rows: [
            {
              sessionId: 'sess-race',
              clientMessageId: 'msg-race',
              agentId: 'main',
              dispatchId: 'disp-race',
              attemptNo: 1,
              leaseEpoch: 1,
            },
          ],
          signal: ac.signal,
          links,
          deps: makeDeps({
            containerConnectTimeoutMs: 5_000,
            resolveContainerLinkEndpoint: async () => ({
              host: '127.0.0.1',
              port: closedPort,
              containerId: carrier.containerId,
            }),
            // Inject createContainerSocket so the pre-dial TCP probe is bypassed and the real
            // ws ECONNREFUSED fires while `start()` is awaiting async work.
            createContainerSocket: (host, port) => new WebSocket(`ws://${host}:${port}/ws`),
          }),
          maxFrameBytes: 1024 * 1024,
          start: async () => {
            await new Promise((r) => setTimeout(r, 80))
          },
          openTimeoutMs: 5_000,
        }),
      (err: unknown) => {
        assert.ok(err instanceof Error)
        assert.doesNotMatch(err.message, /container link rebuild timeout/)
        assert.match(err.message, /ECONNREFUSED|container link closed during rebuild/)
        return true
      },
    )
    const elapsed = Date.now() - startedAt
    assert.ok(elapsed < 1_500, `expected fast fail (<1500ms), took ${elapsed}ms`)
  } finally {
    await links.shutdown()
  }
})

test('readiness wait is bounded and rejects cleanly when container port never comes up', async () => {
  const closedPort = await reserveUnusedPort()
  const links = new ContainerLinkRegistry(emptyPool, null)
  const ac = new AbortController()
  const startedAt = Date.now()
  try {
    await assert.rejects(
      () =>
        rebuildContainerLink({
          carrier,
          rows: [],
          keepAlive: true,
          signal: ac.signal,
          links,
          deps: makeDeps({
            resolveContainerLinkEndpoint: async () => ({
              host: '127.0.0.1',
              port: closedPort,
              containerId: carrier.containerId,
            }),
          }),
          maxFrameBytes: 1024 * 1024,
          start: async () => {},
          readinessBudgetMs: 160,
          probeBackoffMs: [30, 40],
        }),
      /container link rebuild readiness timeout \(ECONNREFUSED\)/,
    )
    const elapsed = Date.now() - startedAt
    assert.ok(elapsed >= 120 && elapsed < 1_500, `expected bounded readiness wait, took ${elapsed}ms`)
  } finally {
    await links.shutdown()
  }
})

test('expired readiness budget never starts a last 1ms retry that hides the actual fault', async t => {
  const links = new ContainerLinkRegistry(emptyPool, null)
  let now = Date.now()
  t.mock.method(Date, 'now', () => now)
  let probes = 0
  try {
    await assert.rejects(
      rebuildContainerLink({
        carrier, rows: [], keepAlive: true, links, signal: new AbortController().signal,
        deps: makeDeps({
          resolveContainerLinkEndpoint: async () => {
            // The endpoint refresh after a refused connection consumes the remaining budget.
            if (probes) now += 160
            return { host: '127.0.0.1', port: 12345, containerId: carrier.containerId }
          },
        }),
        maxFrameBytes: 1024 * 1024,
        start: async () => { throw new Error('unexpected start') },
        readinessBudgetMs: 160,
        probeBackoffMs: [1],
        probeReady: async () => {
          probes++
          throw Object.assign(new Error('not ready'), { code: probes === 1 ? 'ECONNREFUSED' : 'ETIMEDOUT' })
        },
      }),
      /container link rebuild readiness timeout \(ECONNREFUSED\)/,
    )
    assert.equal(probes, 1)
  } finally {
    await links.shutdown()
  }
})

test('readiness wait returns vanished or pending immediately when carrier state changes mid-boot', async () => {
  for (const nextState of ['vanished', 'pending'] as const) {
    const closedPort = await reserveUnusedPort()
    const links = new ContainerLinkRegistry(emptyPool, null)
    const ac = new AbortController()
    let lookups = 0
    const startedAt = Date.now()
    try {
      const result = await rebuildContainerLink({
        carrier,
        rows: [],
        keepAlive: true,
        signal: ac.signal,
        links,
        deps: makeDeps({
          resolveContainerLinkEndpoint: async () => {
            lookups += 1
            if (lookups >= 2) return nextState === 'pending' ? 'pending' : null
            return { host: '127.0.0.1', port: closedPort, containerId: carrier.containerId }
          },
        }),
        maxFrameBytes: 1024 * 1024,
        start: async () => {
          throw new Error('must not start bridge for vanished/pending carrier')
        },
        readinessBudgetMs: 5_000,
        probeBackoffMs: [25],
      })
      assert.equal(result, nextState)
      assert.ok(Date.now() - startedAt < 1_000)
    } finally {
      await links.shutdown()
    }
  }
})

test('readiness wait aborts promptly on signal abort and fails fast on non-transient errors', async () => {
  const closedPort = await reserveUnusedPort()
  const links = new ContainerLinkRegistry(emptyPool, null)
  const ac = new AbortController()
  const abortTimer = setTimeout(() => ac.abort(), 60)
  const startedAt = Date.now()
  try {
    await assert.rejects(
      () =>
        rebuildContainerLink({
          carrier,
          rows: [],
          keepAlive: true,
          signal: ac.signal,
          links,
          deps: makeDeps({
            resolveContainerLinkEndpoint: async () => ({
              host: '127.0.0.1',
              port: closedPort,
              containerId: carrier.containerId,
            }),
          }),
          maxFrameBytes: 1024 * 1024,
          start: async () => {},
          readinessBudgetMs: 5_000,
          probeBackoffMs: [500],
        }),
      /container link recovery stopped/,
    )
    assert.ok(Date.now() - startedAt < 1_000)

    let probeCalls = 0
    await assert.rejects(
      () =>
        rebuildContainerLink({
          carrier,
          rows: [],
          keepAlive: true,
          signal: new AbortController().signal,
          links,
          deps: makeDeps({
            resolveContainerLinkEndpoint: async () => ({
              host: '127.0.0.1',
              port: closedPort,
              containerId: carrier.containerId,
            }),
          }),
          maxFrameBytes: 1024 * 1024,
          start: async () => {},
          readinessBudgetMs: 5_000,
          probeBackoffMs: [50],
          probeReady: async () => {
            probeCalls += 1
            throw Object.assign(new Error('getaddrinfo ENOTFOUND bad-host'), { code: 'ENOTFOUND' })
          },
        }),
      /ENOTFOUND/,
    )
    assert.equal(probeCalls, 1)
  } finally {
    clearTimeout(abortTimer)
    await links.shutdown()
  }
})
