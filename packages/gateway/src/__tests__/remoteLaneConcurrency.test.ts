import { once } from 'node:events'
import { createServer } from 'node:http'
import {
  acquireDelegateRemoteLane as acquireWorker,
  releaseDelegateRemoteLaneSession as releaseWorkerSession,
} from '../remotePool/workerLaneLease.js'
import assert from 'node:assert/strict'
import { Readable } from 'node:stream'
import { describe, it, type TestContext } from 'node:test'
import {
  DELEGATE_REMOTE_LANE_ENSURE_PATH,
  DELEGATE_REMOTE_LANE_RELEASE_PATH,
  delegateRemoteLaneWindow,
} from '@openclaude/protocol'
import {
  acquireDelegateRoutesAndBilling,
  type RouteAcquireInput,
} from '../delegate/remoteLaneAcquire.js'
import type { DelegateRuntimeDeps, DelegateRuntimeHost } from '../delegate/runtimeTypes.js'
import { finalizeDelegateTurnResources } from '../delegate/settlementAndCallback.js'
import {
  _admitDelegateCreate,
  _releaseDelegateSlot,
  _releasePreadmittedDelegateCapacity,
  _tryReserveDelegateSlot,
  _waitForDelegateCapacity,
} from '../delegateCapacityRuntime.js'
import { defaultDelegateEngineBilling } from '../delegateEngineBilling.js'
import { delegateGrokMintModelId } from '../delegateGrokRoute.js'
import { _checkDelegateResourceGate, type DelegateGuardHost } from '../delegateGuard.js'
import { DELEGATE_QUEUE_MAX_WAITERS } from '../delegatePolicy.js'
import { acquireDelegateRemoteLane } from '../delegateRemoteLane.js'
import { runtimeConfigClient } from '../runtimeConfigClient.js'
import type { AgentSession } from '../sessionTypes.js'
import { TaskboardRunControl } from '../taskboard/runControl.js'

const parent = { parentBucketKey: 'agent:main:webchat:dm:parent_1' }
const sessionKey = 'agent:worker:delegate:main:12345678'
const model = 'gpt-6.3-astra-remote'

function capacity(t: TestContext) {
  const limits: Record<string, number> = {
    OPENCLAUDE_DELEGATE_MAX_CONCURRENT: 3,
    OPENCLAUDE_DELEGATE_REVIEW_RESERVED_SLOTS: 1,
    OPENCLAUDE_DELEGATE_MAX_PER_PARENT: 1,
    OPENCLAUDE_DELEGATE_QUEUE_WAIT_MS: 0,
  }
  t.mock.method(runtimeConfigClient, 'getRuntimeValue', (key: string) => limits[key])
  const host = {
    _activeDelegations: 0,
    _runningDelegationsByParent: new Map<string, number>(),
    _delegateQueueWaiters: new Map<string, () => void>(),
    _delegateQueuePollMs: 1,
    _delegateMonotonicMs: () => 0,
    _readDelegateMemoryPressure: () => null,
    _checkDelegateResourceGate,
    _tryReserveDelegateSlot,
    _releaseDelegateSlot,
    _hiddenDelegateGuard: { resetForParent() {} },
    sessions: { async flushSessionTailFolding() {}, async destroySession() {} },
    log: { warn() {} },
  } as unknown as DelegateRuntimeHost & DelegateGuardHost
  return host
}

// Inject only the master HTTP boundary: both ensure and release go through the
// real lane client, including response validation and lease single-flight.
function lane(
  t: TestContext,
  options: { cancel?: boolean; failRelease?: boolean; deny?: boolean } = {},
) {
  const host = capacity(t)
  const counts = { refunds: 0, unregisters: 0, slotReleases: 0 }
  const origReleaseSlot = host._releaseDelegateSlot.bind(host)
  host._releaseDelegateSlot = (opts) => {
    counts.slotReleases += 1
    origReleaseSlot(opts)
  }
  const control = new TaskboardRunControl('run', 'ticket', 'owner', parent.parentBucketKey)
  const agent = { id: 'worker', model }
  const rawUnregister = control.enter(sessionKey, parent.parentBucketKey)
  const ctx: RouteAcquireInput = {
    input: {
      goal: 'inspect',
      targetAgentId: agent.id,
      depth: 1,
      parentSessionKey: parent.parentBucketKey,
      traceId: 'a'.repeat(32),
      taskboardControl: control,
    },
    sessionKey,
    progressRunId: 'run',
    delegatedAgent: agent,
    execAgent: agent,
    explicitTaskboardAgentMatch: false,
    requestedModel: model,
    delegateParent: null,
    slotOpts: parent,
    unregister: () => {
      counts.unregisters += 1
      rawUnregister()
    },
    refundMemberQuota() {
      counts.refunds += 1
    },
    cancelledBeforeSpawn: { kind: 'rejected', httpStatus: 409, message: 'cancelled' },
  }
  const identity = {
    sessionKey,
    dispatchId: 'dispatch',
    ownerId: 'owner',
    leaseEpoch: 4,
    operationId: '11111111-1111-4111-8111-111111111111',
    generation: '9',
  }
  const releases: unknown[] = []
  const env = {
    OPENCLAUDE_V3_MASTER_BASE_URL: 'https://master.invalid',
    OPENCLAUDE_V3_CONTAINER_TOKEN: 'fixture',
  }
  type Fetcher = NonNullable<Parameters<typeof acquireDelegateRemoteLane>[0]['fetcher']>
  const reply = (data: unknown, statusCode = 200) => ({
    statusCode,
    body: Readable.from([Buffer.from(JSON.stringify(data))]),
  })
  const fetcher = (async (url: string, init: { body: string; headersTimeout: number; bodyTimeout: number; signal?: AbortSignal }) => {
    if (url === env.OPENCLAUDE_V3_MASTER_BASE_URL + DELEGATE_REMOTE_LANE_ENSURE_PATH) {
      assert.ok(init.signal && !init.signal.aborted)
      assert.ok(delegateRemoteLaneWindow.workerMs > delegateRemoteLaneWindow.masterMs)
      assert.ok(delegateRemoteLaneWindow.masterMs > delegateRemoteLaneWindow.relayMs)
      assert.equal(init.headersTimeout, delegateRemoteLaneWindow.workerMs)
      assert.equal(init.bodyTimeout, delegateRemoteLaneWindow.workerMs)
      const request = JSON.parse(init.body)
      if (options.deny)
        return reply({ error: { code: 'BAD_SCOPE', message: 'invalid scope' } }, 400)
      if (options.cancel) control.requestStop()
      return reply({
        ...identity,
        canonicalModel: request.model,
        engine: 'codex',
        turnKey: 'b'.repeat(64),
        billingRequestId: 'billing',
        modelAuthority: { authority: {}, lease: {} },
        executionBackend: {
          kind: 'remote-driver-v4',
          version: 4,
          engineId: 'codex',
          authorityEngine: 'codex',
          driverId: 'codex',
          driverVersion: '1.0.0',
          profileId: 'profile',
          authEpoch: 'epoch',
          sessionKey: request.sessionKey,
          operationId: identity.operationId,
          generation: identity.generation,
        },
      })
    }
    if (url !== env.OPENCLAUDE_V3_MASTER_BASE_URL + DELEGATE_REMOTE_LANE_RELEASE_PATH) {
      throw new Error('unexpected lane endpoint')
    }
    releases.push(JSON.parse(init.body))
    if (options.failRelease && releases.length === 1) throw new Error('transport disconnected')
    return reply({ released: true, state: 'released' })
  }) as unknown as Fetcher
  const deps = {
    isDelegateSmEnabled: () => false,
    delegateGrokMintModelId,
    defaultDelegateEngineBilling,
    acquireDelegateRemoteLane: (args) => acquireDelegateRemoteLane({ ...args, env, fetcher }),
  } as DelegateRuntimeDeps
  assert.equal(_tryReserveDelegateSlot.call(host, parent), null)
  return {
    host,
    ctx,
    control,
    counts,
    identity,
    releases,
    acquire: () => acquireDelegateRoutesAndBilling(host, deps, ctx),
  }
}

function assertReleased(host: DelegateRuntimeHost) {
  assert.equal(host._activeDelegations, 0)
  assert.equal(host._runningDelegationsByParent?.size, 0)
  assert.equal(host._delegateQueueWaiters?.size, 0)
  assert.equal(_tryReserveDelegateSlot.call(host, parent), null)
  _releaseDelegateSlot.call(host, parent)
}

describe('Delegate remote lane — capacity and lease ownership', () => {
  it('both callers share the lane client; a 200 without a valid receipt cannot confirm release', async () => {
    assert.equal(acquireDelegateRemoteLane, acquireWorker)
    const replies = ['not json', '{"released":false,"state":"pending"}', '{"released":true,"state":"released"}']
    const input = {
      sessionKey: 'agent:main:webchat:dm:worker',
      operationId: '11111111-1111-4111-8111-111111111111',
      generation: '9',
    }
    const requests: Array<{ path: string | undefined; method: string | undefined; body: string }> = []
    const server = createServer((req, res) => {
      let body = ''
      req.setEncoding('utf8')
      req.on('data', (part: string) => { body += part })
      req.on('end', () => {
        requests.push({ path: req.url, method: req.method, body })
        res.end(replies.shift())
      })
    })
    server.listen(0, '127.0.0.1')
    await once(server, 'listening')
    try {
      const address = server.address()
      assert.ok(address && typeof address !== 'string')
      const env = {
        OPENCLAUDE_V3_MASTER_BASE_URL: `http://127.0.0.1:${address.port}`,
        OPENCLAUDE_V3_CONTAINER_TOKEN: 'fixture',
      }
      for (const expected of [
        { released: false, state: 'http_200' },
        { released: false, state: 'pending' },
        { released: true, state: 'released' },
      ]) {
        const reply = await releaseWorkerSession({ ...input, env })
        assert.deepEqual(reply, expected)
        const request = requests.shift()
        assert.ok(request)
        assert.equal(request.path, DELEGATE_REMOTE_LANE_RELEASE_PATH)
        assert.equal(request.method, 'POST')
        assert.deepEqual(JSON.parse(request.body), { ...input, releaseLane: true })
        assert.equal(requests.length, 0)
      }
    } finally {
      await new Promise<void>(resolve => server.close(() => resolve()))
    }
  })

  it('enforces parent and global caps without consuming the reserved review slot', (t) => {
    const host = capacity(t)
    const other = { parentBucketKey: 'second' }
    const review = { ...parent, isReview: true }
    assert.equal(host._tryReserveDelegateSlot(parent), null)
    assert.deepEqual(host._tryReserveDelegateSlot(parent), { kind: 'concurrency' })
    assert.equal(host._tryReserveDelegateSlot(other), null)
    assert.deepEqual(host._tryReserveDelegateSlot({ parentBucketKey: 'third' }), {
      kind: 'concurrency',
    })
    assert.equal(host._tryReserveDelegateSlot(review), null)
    assert.deepEqual(host._tryReserveDelegateSlot(review), { kind: 'concurrency' })
    assert.equal(host._activeDelegations, 3)
    assert.equal(host._runningDelegationsByParent?.get(parent.parentBucketKey), 1)
    for (const opts of [review, other, parent]) host._releaseDelegateSlot(opts)
    assertReleased(host)
  })

  it('awards one freed slot to only one queued contender and removes the timed-out peer', async (t) => {
    const host = capacity(t)
    assert.equal(host._tryReserveDelegateSlot(parent), null)
    // A zero wait budget permits exactly one recheck. Release synchronously
    // before either poll runs; the winner need not be FIFO.
    const pending = ['one', 'two'].map((key) =>
      _waitForDelegateCapacity.call(host, { ...parent, sessionKey: key }),
    )
    assert.equal(host._delegateQueueWaiters?.size, 2)
    host._releaseDelegateSlot(parent)
    assert.deepEqual((await Promise.all(pending)).map((r) => r.status).sort(), ['ok', 'timeout'])
    assert.equal(host._activeDelegations, 1)
    assert.equal(host._runningDelegationsByParent?.get(parent.parentBucketKey), 1)
    host._releaseDelegateSlot(parent)
    assertReleased(host)
  })

  it('bounds the queue, wakes cancellation and rolls back pre-admission exactly once', async (t) => {
    const host = capacity(t)
    assert.equal(_admitDelegateCreate.call(host, sessionKey, parent), 'slot')
    const waits = Array.from({ length: DELEGATE_QUEUE_MAX_WAITERS }, (_, i) =>
      _waitForDelegateCapacity.call(host, { ...parent, sessionKey: `wait-${i}` }),
    )
    const excess = await _waitForDelegateCapacity.call(host, { ...parent, sessionKey: 'extra' })
    assert.equal(excess.status, 'queue_full')
    for (const abort of host._delegateQueueWaiters!.values()) abort()
    assert.ok((await Promise.all(waits)).every((result) => result.status === 'aborted'))
    assert.equal(host._activeDelegations, 1)
    const input = {
      targetAgentId: 'worker',
      goal: 'inspect',
      depth: 1,
      sessionKey,
      capacityReserved: true,
      capacitySlotOpts: parent,
    }
    _releasePreadmittedDelegateCapacity.call(host, input)
    _releasePreadmittedDelegateCapacity.call(host, input)
    assertReleased(host)
  })

  for (const outcome of ['completed', 'executed_error'] as const) {
    it(`releases local and exact remote ownership after ${outcome}`, async (t) => {
      const { host, ctx, identity, releases, acquire } = lane(t)
      const result = await acquire()
      assert.ok(result.ok)
      assert.equal(host._activeDelegations, 1)
      const failed = outcome === 'executed_error'
      await finalizeDelegateTurnResources(host, {
        ...ctx,
        routeBundle: result.bundle,
        session: { sessionKey } as AgentSession,
        buffers: {
          durableTranscript: [],
          durableRuntimeEvents: [],
          durableEngineBillings: [],
          durableGoalUsageRecords: [],
          getLastChildActivityAt: () => 0,
          markChildActivity() {},
        },
        outcome: {
          output: failed ? '' : 'done',
          error: failed ? 'driver error' : '',
          cancelled: false,
          timedOut: false,
          submitSettled: true,
          turnStartedAt: 0,
          liveEngineBilling: null,
          liveSettleTask: null,
          liveExternalBilling: null,
        },
      })
      assert.deepEqual(releases, [{ ...identity, outcome, releaseLane: true }])
      assertReleased(host)
    })
  }

  it('returns the local slot on a denied ensure without releasing an unowned lane', async (t) => {
    const { host, releases, acquire } = lane(t, { deny: true })
    const result = await acquire()
    assert.ok(!result.ok && result.result.kind === 'rejected')
    assert.equal(result.result.httpStatus, 400)
    assert.match(result.result.message, /BAD_SCOPE/)
    assert.deepEqual(releases, [])
    assertReleased(host)
  })

  it('unwinds both slots when cancellation races a successful master ensure', async (t) => {
    const { host, ctx, identity, releases, acquire } = lane(t, { cancel: true })
    const result = await acquire()
    assert.ok(!result.ok)
    assert.deepEqual(result.result, ctx.cancelledBeforeSpawn)
    assert.deepEqual(releases, [{ ...identity, outcome: 'interrupted', releaseLane: true }])
    assertReleased(host)
  })

  it('coalesces concurrent releases but caches only a confirmed retry', async (t) => {
    const { host, releases, acquire } = lane(t, { failRelease: true })
    const result = await acquire()
    assert.ok(result.ok)
    const lease = result.bundle.remoteLaneLease!
    const first = lease.release({ outcome: 'interrupted' })
    const duplicate = lease.release({ outcome: 'interrupted' })
    assert.equal(first, duplicate)
    assert.deepEqual(await first, { released: false, state: 'transport_error' })
    assert.equal(releases.length, 1)
    await result.bundle.cancelPreparation()
    assertReleased(host)
    assert.deepEqual(await lease.release(), { released: true, state: 'released' })
    assert.equal(releases.length, 2)
    assert.deepEqual(releases[0], releases[1])
  })

  it('releases slot, quota, unregister, and lease timer exactly once on cancel race with failover enabled', async (t) => {
    const prevFailover = process.env.OC_ANTIGRAVITY_FAILOVER
    process.env.OC_ANTIGRAVITY_FAILOVER = 'on'
    try {
      const { host, ctx, counts, identity, releases, acquire } = lane(t, { cancel: true })
      const timer = setInterval(() => {}, 60_000)
      timer.unref()
      ctx.input._leaseTimer = timer

      const result = await acquire()
      assert.ok(!result.ok)
      assert.deepEqual(result.result, ctx.cancelledBeforeSpawn)
      assert.deepEqual(releases, [{ ...identity, outcome: 'interrupted', releaseLane: true }])
      assert.equal(counts.slotReleases, 1)
      assert.equal(counts.refunds, 1)
      assert.equal(counts.unregisters, 1)
      assert.equal(ctx.input._leaseTimer, undefined)
      assertReleased(host)
    } finally {
      if (prevFailover === undefined) Reflect.deleteProperty(process.env, 'OC_ANTIGRAVITY_FAILOVER')
      else process.env.OC_ANTIGRAVITY_FAILOVER = prevFailover
    }
  })

  it('releases slot and quota exactly once on pre-ensure cancel inside acquireRemotePoolLaneStep with failover enabled', async (t) => {
    const prevFailover = process.env.OC_ANTIGRAVITY_FAILOVER
    process.env.OC_ANTIGRAVITY_FAILOVER = 'on'
    try {
      const { host, ctx, control, counts, releases } = lane(t)
      ctx.input.backgroundJobId = 'job-pre-ensure-cancel'
      host._delegateJobs = {
        claimQueued: () => {
          // Cancel after the top-level guard passes so acquireRemotePoolLaneStep's pre-ensure cancel branch executes.
          control.requestStop()
          return { ok: true, claimToken: 'tok', fencingEpoch: 1 }
        },
        casHeartbeat: () => true,
        snapshotOf: () => undefined,
      } as unknown as DelegateRuntimeHost['_delegateJobs']
      const deps = {
        isDelegateSmEnabled: () => true,
        DELEGATE_LEASE_HEARTBEAT_MS: 60_000,
        DELEGATE_LEASE_HEARTBEAT_MAX_BEATS: 480,
        delegateGrokMintModelId,
        defaultDelegateEngineBilling,
        acquireDelegateRemoteLane: async () => {
          throw new Error('acquireDelegateRemoteLane should not be called after pre-ensure cancel')
        },
      } as unknown as DelegateRuntimeDeps

      const result = await acquireDelegateRoutesAndBilling(host, deps, ctx)
      assert.ok(!result.ok)
      assert.deepEqual(result.result, ctx.cancelledBeforeSpawn)
      assert.deepEqual(releases, [])
      assert.equal(counts.slotReleases, 1)
      assert.equal(counts.refunds, 1)
      assert.equal(counts.unregisters, 1)
      assert.equal(ctx.input._leaseTimer, undefined)
      assertReleased(host)
    } finally {
      if (prevFailover === undefined) Reflect.deleteProperty(process.env, 'OC_ANTIGRAVITY_FAILOVER')
      else process.env.OC_ANTIGRAVITY_FAILOVER = prevFailover
    }
  })

  it('does not double-release when engine-reported billing rejects immediately for missing model with failover enabled', async (t) => {
    const prevFailover = process.env.OC_ANTIGRAVITY_FAILOVER
    process.env.OC_ANTIGRAVITY_FAILOVER = 'on'
    try {
      const host = capacity(t)
      const counts = { refunds: 0, unregisters: 0, slotReleases: 0 }
      const origReleaseSlot = host._releaseDelegateSlot.bind(host)
      host._releaseDelegateSlot = (opts) => {
        counts.slotReleases += 1
        origReleaseSlot(opts)
      }
      assert.equal(_tryReserveDelegateSlot.call(host, parent), null)
      const timer = setInterval(() => {}, 60_000)
      timer.unref()
      const ctx: RouteAcquireInput = {
        input: {
          goal: 'inspect',
          targetAgentId: 'worker',
          depth: 1,
          parentSessionKey: parent.parentBucketKey,
          traceId: 'a'.repeat(32),
          _leaseTimer: timer,
        },
        sessionKey,
        progressRunId: 'run-missing-model',
        delegatedAgent: { id: 'worker', model: '' } as RouteAcquireInput['delegatedAgent'],
        execAgent: { id: 'worker', model: '' } as RouteAcquireInput['execAgent'],
        explicitTaskboardAgentMatch: false,
        requestedModel: '',
        delegateParent: null,
        slotOpts: parent,
        unregister: () => {
          counts.unregisters += 1
        },
        refundMemberQuota: () => {
          counts.refunds += 1
        },
        cancelledBeforeSpawn: { kind: 'rejected', httpStatus: 409, message: 'cancelled' },
      }
      const deps = {
        isDelegateSmEnabled: () => false,
        delegateGrokMintModelId,
        shouldMintDelegateGrokRoute: () => false,
        shouldAdmitDelegateEngineBilling: () => true,
        defaultDelegateEngineBilling,
      } as unknown as DelegateRuntimeDeps

      const result = await acquireDelegateRoutesAndBilling(host, deps, ctx)
      assert.ok(!result.ok && result.result.kind === 'rejected')
      assert.equal(result.result.httpStatus, 500)
      assert.equal(counts.slotReleases, 1)
      assert.equal(counts.refunds, 1)
      assert.equal(counts.unregisters, 1)
      assert.equal(ctx.input._leaseTimer, undefined)
      assertReleased(host)
    } finally {
      if (prevFailover === undefined) Reflect.deleteProperty(process.env, 'OC_ANTIGRAVITY_FAILOVER')
      else process.env.OC_ANTIGRAVITY_FAILOVER = prevFailover
    }
  })

  it('keeps bundle.cancelPreparation idempotent and clears _leaseTimer', async (t) => {
    const { host, ctx, counts, acquire } = lane(t)
    const timer = setInterval(() => {}, 60_000)
    timer.unref()
    ctx.input._leaseTimer = timer

    const result = await acquire()
    assert.ok(result.ok)
    await result.bundle.cancelPreparation()
    await result.bundle.cancelPreparation()
    assert.equal(counts.slotReleases, 1)
    assert.equal(counts.refunds, 1)
    assert.equal(counts.unregisters, 1)
    assert.equal(ctx.input._leaseTimer, undefined)
    assertReleased(host)
  })
})
