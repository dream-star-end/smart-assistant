/**
 * OCV5-1022: Cross-slot handover stop/teardown semantics in `laneRuntimeLifecycle.ts`.
 *
 * Verifies:
 * 1. Remote already stopped (`host.stop()` proved `{ remoteStopped: true }`) but post-stop local
 *    teardown throws (e.g. `REMOTE_LOCAL_STOP_TIMEOUT`, leaving only an idle `driver_worker`) ->
 *    `stopLaneAsync` cleans up `lane.view`, `owner.json`, drain handle, and worker, allowing
 *    peer slot handover (`releaseSessionIfIdle` -> `ensureLane`) to succeed cleanly.
 * 2. Idle lane that never provisioned/opened on remote host whose `relay.stop()` rejects before
 *    returning `remoteStopped: true` -> `stopLaneAsync` verifies via `host.stop()` and releases.
 * 3. Conservative split-brain protection: remote WAS provisioned/opened and `host.stop()` fails ->
 *    `stopLaneAsync` fails closed (`unknown`), preserves `lane.view`, `owner.json`, and drain
 *    registration, and blocks peer slot handover (`REMOTE_POOL_DRAINING_RETRY_LATER`).
 * 4. Fenced lane auto-cleanup when `host.stop()` proved `remoteStopped: true` before `rawStop()`
 *    rejected -> drain handle flips idle and scheduled cleanup removes `lane.view` + `owner.json`
 *    without re-waiting `waitLocalStop()`.
 */
import assert from 'node:assert/strict'
import { generateKeyPairSync, randomBytes, randomUUID } from 'node:crypto'
import { existsSync, mkdtempSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { test } from 'node:test'
import {
  REMOTE_DRIVER_BACKEND,
  REMOTE_DRIVER_PROTOCOL_VERSION,
  remoteCanonicalSha256,
} from '@openclaude/protocol'
import type { RemoteFinanceFactory } from '../../remoteFinance.js'
import {
  type RemoteDriverV4LanePlacement,
  type RemoteLanePlacement,
  __createNonRootRemoteLaneRuntimeForTests,
} from '../../remoteLaneRuntimeEntry.js'
import type { ActiveLane, ChatOwner } from '../laneRuntimeTypes.js'
import type { RemotePoolBinding, RemotePoolHostPort } from '../types.js'

const MODEL = 'claude-opus-5-5-remote'
const DOCKER_1 = 'a'.repeat(64)
const HEX64 = 'e'.repeat(64)
const ENV = { OC_SELFHOST_CC5_T1555U_ENABLED: '1', OC_SELFHOST_CC5_T1555U_TEST_UID: '912' }

const financeFactory: RemoteFinanceFactory = () => ({
  async admit() {
    throw new Error('legacy admit unused in v4')
  },
  async admitV4() {
    return {
      requestId: 'lifecycle-v4-req',
      async beforeHostStart() {},
      async beforeDispatch() {},
      async bindNativeThread() {
        return null
      },
      async terminal() {
        return { state: 'proven', requestId: 'lifecycle-v4-req' }
      },
      async abandonUndispatched() {
        return { state: 'proven', requestId: 'lifecycle-v4-abandon' }
      },
      async stop() {},
    }
  },
})

function makeKeyring() {
  const key = generateKeyPairSync('ed25519')
  const publicKeyring = `fixture-key:${(key.publicKey.export({ format: 'jwk' }) as { x: string }).x}`
  return { key, publicKeyring }
}

function makeV4Placement(input: {
  operationId: string
  runId: string
  generation: string
  dockerId: string
  containerDbId: string
  sessionKey: string
  canonicalModel: string
}): RemoteLanePlacement {
  const upstreamModel = input.canonicalModel.replace(/-remote$/, '')
  const sshTarget = Object.freeze({
    host: 'node.example',
    port: 22,
    user: 'box',
    keyPath: '/unused',
    knownHostsPath: '/unused',
    controllerSha256: '0'.repeat(64),
    taskRootPrefix: '/home/box/oc-remotedrv-',
    upstreamModel,
  })
  const taskRoot = `/home/box/oc-remotedrv-cc-${input.operationId.replace(/-/g, '').slice(0, 24)}-g${input.generation}`
  const manifest = Object.freeze({
    version: REMOTE_DRIVER_PROTOCOL_VERSION,
    driverId: 'cc',
    engineId: 'ccb',
    authorityEngine: 'ccb' as const,
    driverVersion: '1.0.0',
    driverDigest: HEX64,
    coreDigest: HEX64,
    probeFingerprint: HEX64,
    root: taskRoot,
    operationId: input.operationId,
    runId: input.runId,
    generation: input.generation,
    profileId: '11111111-1111-4111-8111-111111111111',
    authEpoch: 'epoch-1',
    model: upstreamModel,
    nativeSessionId: null,
    homePath: '/home/box/.claude',
  })
  const binding: Readonly<RemotePoolBinding> = Object.freeze({
    version: REMOTE_DRIVER_PROTOCOL_VERSION,
    backendKind: REMOTE_DRIVER_BACKEND,
    canonicalModel: input.canonicalModel,
    upstreamModel,
    driverId: 'cc',
    engineId: 'ccb',
    authorityEngine: 'ccb',
    driverVersion: '1.0.0',
    driverDigest: HEX64,
    coreDigest: HEX64,
    probeFingerprint: HEX64,
    sessionKey: input.sessionKey,
    uid: '912',
    containerDbId: input.containerDbId,
    dockerId: input.dockerId,
    operationId: input.operationId,
    runId: input.runId,
    generation: input.generation,
    profileId: manifest.profileId,
    authEpoch: manifest.authEpoch,
    manifestSha256: remoteCanonicalSha256(manifest),
    capability: randomBytes(32).toString('hex'),
    expiresAt: Date.now() + 600_000,
  })
  const v4: RemoteDriverV4LanePlacement = {
    binding,
    sshTarget,
    spec: {
      controllerPath: '/opt/openclaude/remote-driver/controller.py',
      controllerSha256: '0'.repeat(64),
      manifest,
      driverContext: {},
      verifiedProbe: Object.freeze({
        schemaVersion: REMOTE_DRIVER_PROTOCOL_VERSION,
        engineId: 'ccb',
        driverId: 'cc',
        driverVersion: '1.0.0',
        source: 'cc:probe',
        freshness: 'cli-observed' as const,
        authPresent: true,
        accountObserved: true,
        cliVersion: '1.0.0',
        cliSha256: HEX64,
        models: Object.freeze([
          {
            upstreamModelId: upstreamModel,
            displayName: upstreamModel,
            supportedEfforts: ['medium', 'high'],
            defaultEffort: 'high',
            supportsAdaptiveThinking: true,
            supportsVision: true,
          },
        ]),
        rawResponseSha256: HEX64,
        observedAt: '2026-12-04T00:00:00.000Z',
      }),
    },
  }
  return {
    target: sshTarget,
    taskRoot,
    operationId: input.operationId,
    runId: input.runId,
    generation: input.generation,
    provisionPacket: Buffer.from('{}'),
    profileId: 'profile-1',
    v4,
  }
}

function getInternalLane(runtime: unknown, sessionKey: string): ActiveLane {
  const chats = (runtime as { chats: Map<string, ChatOwner> }).chats
  const lane = chats.get(sessionKey)?.lane
  assert.ok(lane, `expected active lane for ${sessionKey}`)
  return lane
}

test('OCV5-1022: stopLaneAsync releases view & owner.json when host.stop proves remoteStopped despite post-stop local failure', async () => {
  const tmp = mkdtempSync('/tmp/l1-')
  const baseRoot = join(tmp, 'r')
  const { publicKeyring } = makeKeyring()
  const sessionKey = 'agent:main:webchat:dm:webmx8djk4znbo26k'
  const states: Array<{ op: string; state: string }> = []
  const drainRelays = new Map<string, { readonly idle: boolean }>()
  let hostStopCalls = 0

  try {
    const blue = __createNonRootRemoteLaneRuntimeForTests({
      selfhost: true,
      env: ENV,
      financeFactory,
      hooks: {
        async place(req) {
          return makeV4Placement({
            operationId: randomUUID(),
            runId: randomUUID(),
            generation: '1',
            dockerId: req.dockerId,
            containerDbId: req.containerDbId,
            sessionKey: req.sessionKey,
            canonicalModel: req.canonicalModel,
          })
        },
        async onState(op, state) {
          states.push({ op, state })
        },
        async onNativeThread() {},
        async onRemoteStart() {},
        registerDrainRelay(id, relay) {
          drainRelays.set(id, relay)
          return () => drainRelays.delete(id)
        },
      },
      configuration: () => ({
        baseRoot,
        controllerPath: '/unused/controller',
        ownerSlot: 'blue',
        ownerInstanceId: 'blue-1022-1',
        admitReservationMs: 0,
        v4HostFactory: (): RemotePoolHostPort => ({
          async preflight() {
            return { memoryOk: true, activeSessions: 0 }
          },
          async provision() {},
          open() {
            throw new Error('open unused')
          },
          async stop() {
            hostStopCalls += 1
            return { remoteStopped: true as const }
          },
        }),
      }),
    })!

    const handle = (await blue.prepare({
      uid: 912,
      containerDbId: '101',
      local: true,
      publicKeyring,
    }))!
    await blue.bindCreated(handle, DOCKER_1)
    await blue.activate(handle, DOCKER_1)

    const blueBackend = await blue.ensureLane({
      uid: 912,
      containerDbId: '101',
      sessionKey,
      canonicalModel: MODEL,
    })
    const blueLane = getInternalLane(blue, sessionKey)
    const blueView = join(handle.mountSource, blueBackend.operationId)
    const blueOwnerEvidence = join(blueLane.dir, 'owner.json')
    assert.equal(existsSync(join(blueView, 'owner.json')), true)
    assert.equal(existsSync(blueOwnerEvidence), true)
    assert.equal(drainRelays.size, 1)

    // Simulate interrupted turn: host.stop() succeeds inside relay.stop(), then waitLocalStop()
    // rejects with REMOTE_LOCAL_STOP_TIMEOUT before relay.stop() can return { remoteStopped: true }.
    const origRelay = blueLane.relay as unknown as {
      host: RemotePoolHostPort
      stop: () => Promise<{ remoteStopped: true }>
    }
    origRelay.stop = async () => {
      await origRelay.host.stop()
      throw new Error('REMOTE_LOCAL_STOP_TIMEOUT')
    }

    const green = __createNonRootRemoteLaneRuntimeForTests({
      selfhost: true,
      env: ENV,
      financeFactory,
      hooks: {
        async place(req) {
          return makeV4Placement({
            operationId: randomUUID(),
            runId: randomUUID(),
            generation: '2',
            dockerId: req.dockerId,
            containerDbId: req.containerDbId,
            sessionKey: req.sessionKey,
            canonicalModel: req.canonicalModel,
          })
        },
        async onState() {},
        async onNativeThread() {},
        async onRemoteStart() {},
      },
      configuration: () => ({
        baseRoot,
        controllerPath: '/unused/controller',
        ownerSlot: 'green',
        ownerInstanceId: 'green-1022-1',
        admitReservationMs: 0,
        v4HostFactory: (): RemotePoolHostPort => ({
          async preflight() {
            return { memoryOk: true, activeSessions: 0 }
          },
          async provision() {},
          open() {
            throw new Error('open unused')
          },
          async stop() {
            return { remoteStopped: true as const }
          },
        }),
        peerSessionHandover: async ({ sessionKey: sk, operationId }) => {
          const res = await blue.releaseSessionIfIdle?.(sk, { operationId })
          if (res?.status === 'released' || res?.status === 'not_found') return 'released'
          if (res?.status === 'busy') return 'busy'
          return 'unavailable'
        },
      }),
    })!

    const greenBackend = await green.ensureLane({
      uid: 912,
      containerDbId: '101',
      sessionKey,
      canonicalModel: MODEL,
    })
    assert.equal(greenBackend.kind, REMOTE_DRIVER_BACKEND)
    assert.notEqual(greenBackend.operationId, blueBackend.operationId)
    assert.equal(hostStopCalls, 1)
    assert.equal(existsSync(blueView), false, 'old lane view must be deleted')
    assert.equal(existsSync(blueOwnerEvidence), false, 'old evidence owner.json must be deleted')
    assert.equal(drainRelays.size, 0, 'old drain registration must be cleared once released')
    assert.deepEqual(
      states.filter((s) => s.op === blueBackend.operationId).map((s) => s.state),
      ['running', 'released'],
    )

    await green.drainOwnIdleAndOwnedLanes?.({ force: true })
    await green.release('101')
  } finally {
    rmSync(tmp, { recursive: true, force: true })
  }
})

test('OCV5-1022: stopLaneAsync releases unprovisioned idle lane via direct host.stop fallback when relay.stop fails early', async () => {
  const tmp = mkdtempSync('/tmp/l2-')
  const baseRoot = join(tmp, 'r')
  const { publicKeyring } = makeKeyring()
  const sessionKey = 'agent:main:webchat:dm:webmx8e0maxqkcbov'
  let hostStopCalls = 0

  try {
    const blue = __createNonRootRemoteLaneRuntimeForTests({
      selfhost: true,
      env: ENV,
      financeFactory,
      hooks: {
        async place(req) {
          return makeV4Placement({
            operationId: randomUUID(),
            runId: randomUUID(),
            generation: '1',
            dockerId: req.dockerId,
            containerDbId: req.containerDbId,
            sessionKey: req.sessionKey,
            canonicalModel: req.canonicalModel,
          })
        },
        async onState() {},
        async onNativeThread() {},
        async onRemoteStart() {},
      },
      configuration: () => ({
        baseRoot,
        controllerPath: '/unused/controller',
        ownerSlot: 'blue',
        ownerInstanceId: 'blue-1022-2',
        admitReservationMs: 0,
        v4HostFactory: (): RemotePoolHostPort => ({
          async preflight() {
            return { memoryOk: true, activeSessions: 0 }
          },
          async provision() {},
          open() {
            throw new Error('open unused')
          },
          async stop() {
            hostStopCalls += 1
            return { remoteStopped: true as const, noHostEffect: true }
          },
        }),
      }),
    })!

    const handle = (await blue.prepare({
      uid: 912,
      containerDbId: '102',
      local: true,
      publicKeyring,
    }))!
    await blue.bindCreated(handle, DOCKER_1)
    await blue.activate(handle, DOCKER_1)

    const blueBackend = await blue.ensureLane({
      uid: 912,
      containerDbId: '102',
      sessionKey,
      canonicalModel: MODEL,
    })
    const blueLane = getInternalLane(blue, sessionKey)
    const blueView = join(handle.mountSource, blueBackend.operationId)

    // Relay never provisioned/opened on remote host; relay.stop throws before calling host.stop.
    ;(blueLane.relay as unknown as { stop: () => Promise<{ remoteStopped: true }> }).stop = async () => {
      throw new Error('REMOTE_DRIVER_WORKER_EXITED:0')
    }

    const res = await blue.releaseSessionIfIdle?.(sessionKey, {
      operationId: blueBackend.operationId,
    })
    assert.deepEqual(res, { status: 'released' })
    assert.equal(hostStopCalls, 1)
    assert.equal(existsSync(blueView), false)
    assert.equal(existsSync(join(blueLane.dir, 'owner.json')), false)

    await blue.release('102')
  } finally {
    rmSync(tmp, { recursive: true, force: true })
  }
})

test('OCV5-1022: preserve an unproven stop and automatically recover only the revoked generation', async (t) => {
  const tmp = mkdtempSync('/tmp/l3-')
  const baseRoot = join(tmp, 'r')
  const { publicKeyring } = makeKeyring()
  const sessionKey = 'agent:main:webchat:dm:splitbrain_guard'
  const states: Array<{ op: string; state: string }> = []
  const drainRelays = new Map<string, { readonly idle: boolean }>()
  let allowHostStop = false

  try {
    const blue = __createNonRootRemoteLaneRuntimeForTests({
      selfhost: true,
      env: ENV,
      financeFactory,
      hooks: {
        async place(req) {
          return makeV4Placement({
            operationId: randomUUID(),
            runId: randomUUID(),
            generation: '1',
            dockerId: req.dockerId,
            containerDbId: req.containerDbId,
            sessionKey: req.sessionKey,
            canonicalModel: req.canonicalModel,
          })
        },
        async onState(op, state) {
          states.push({ op, state })
        },
        async onNativeThread() {},
        async onRemoteStart() {},
        registerDrainRelay(id, relay) {
          drainRelays.set(id, relay)
          return () => drainRelays.delete(id)
        },
      },
      configuration: () => ({
        baseRoot,
        controllerPath: '/unused/controller',
        ownerSlot: 'blue',
        ownerInstanceId: 'blue-1022-3',
        admitReservationMs: 0,
        v4HostFactory: (): RemotePoolHostPort => ({
          async preflight() {
            return { memoryOk: true, activeSessions: 0 }
          },
          async provision() {},
          open() {
            throw new Error('open unused')
          },
          async stop() {
            if (!allowHostStop) {
              throw new Error('REMOTE_STOP_UNKNOWN')
            }
            return { remoteStopped: true as const }
          },
        }),
      }),
    })!

    const handle = (await blue.prepare({
      uid: 912,
      containerDbId: '103',
      local: true,
      publicKeyring,
    }))!
    await blue.bindCreated(handle, DOCKER_1)
    await blue.activate(handle, DOCKER_1)

    const blueBackend = await blue.ensureLane({
      uid: 912,
      containerDbId: '103',
      sessionKey,
      canonicalModel: MODEL,
    })
    const blueLane = getInternalLane(blue, sessionKey)
    const blueView = join(handle.mountSource, blueBackend.operationId)
    const blueOwnerEvidence = join(blueLane.dir, 'owner.json')

    // Mark remote host as provisioned (active remote workload possible).
    const trackedHost = (blueLane.relay as unknown as { host: RemotePoolHostPort }).host
    await trackedHost.provision([])

    const green = __createNonRootRemoteLaneRuntimeForTests({
      selfhost: true,
      env: ENV,
      financeFactory,
      hooks: {
        async place(req) {
          return makeV4Placement({
            operationId: randomUUID(),
            runId: randomUUID(),
            generation: '2',
            dockerId: req.dockerId,
            containerDbId: req.containerDbId,
            sessionKey: req.sessionKey,
            canonicalModel: req.canonicalModel,
          })
        },
        async onState() {},
        async onNativeThread() {},
        async onRemoteStart() {},
      },
      configuration: () => ({
        baseRoot,
        controllerPath: '/unused/controller',
        ownerSlot: 'green',
        ownerInstanceId: 'green-1022-3',
        admitReservationMs: 0,
        v4HostFactory: (): RemotePoolHostPort => ({
          async preflight() {
            return { memoryOk: true, activeSessions: 0 }
          },
          async provision() {},
          open() {
            throw new Error('open unused')
          },
          async stop() {
            return { remoteStopped: true as const }
          },
        }),
        peerSessionHandover: async ({ sessionKey: sk, operationId }) => {
          const res = await blue.releaseSessionIfIdle?.(sk, { operationId })
          if (res?.status === 'released' || res?.status === 'not_found') return 'released'
          if (res?.status === 'busy') return 'busy'
          return 'unavailable'
        },
      }),
    })!

    t.mock.timers.enable({ apis: ['setTimeout'] })
    const stop = t.mock.method(blueLane.relay, 'stop')
    // Because remote was provisioned and host.stop() failed, handover MUST fail closed.
    await assert.rejects(
      green.ensureLane({
        uid: 912,
        containerDbId: '103',
        sessionKey,
        canonicalModel: MODEL,
      }),
      /REMOTE_POOL_DRAINING_RETRY_LATER/,
    )
    assert.equal(existsSync(join(blueView, 'owner.json')), true, 'owner.json must stay on unproven stop')
    assert.equal(existsSync(blueOwnerEvidence), true, 'evidence owner.json must stay on unproven stop')
    assert.equal(drainRelays.size, 1, 'drain registration must NOT be falsely cleared on unproven stop')
    assert.equal(
      states.filter((s) => s.op === blueBackend.operationId).at(-1)?.state,
      'unknown',
    )

    try {
      const owner = (blue as unknown as { chats: Map<string, ChatOwner> }).chats.get(sessionKey)!
      const drain = drainRelays.get(`${blueBackend.operationId}:1`)!
      assert.equal(drain.idle, false)
      assert.equal(stop.mock.callCount(), 1)
      const readyQueue = owner.tail
      t.mock.timers.tick(999)
      assert.equal(stop.mock.callCount(), 1)
      t.mock.timers.tick(1)
      assert.equal(stop.mock.callCount(), 2)
      await assert.rejects(stop.mock.calls[1]!.result!, /REMOTE_STOP_UNKNOWN/)
      assert.equal(owner.tail, readyQueue, 'proof retries must not hold the chat queue')
      t.mock.timers.tick(1_999)
      assert.equal(stop.mock.callCount(), 2)
      t.mock.timers.tick(1)
      assert.equal(stop.mock.callCount(), 3)
      await assert.rejects(stop.mock.calls[2]!.result!, /REMOTE_STOP_UNKNOWN/)
      assert.equal(drain.idle, false)
      assert.equal(existsSync(blueOwnerEvidence), true)
      assert.equal(existsSync(blueView), true)

      const otherKey = 'agent:main:webchat:dm:busy_elsewhere'
      await blue.ensureLane({
        uid: 912,
        containerDbId: '103',
        sessionKey: otherKey,
        canonicalModel: MODEL,
      })
      const other = getInternalLane(blue, otherKey)
      other.activeControlRequests = 1
      const otherStop = t.mock.method(other.relay, 'stop')
      // Even if ownership turns over before a retry, neither generation may be touched.
      owner.lane = other
      t.mock.timers.tick(4_000)
      owner.lane = blueLane
      assert.equal(stop.mock.callCount(), 3)
      assert.equal(otherStop.mock.callCount(), 0)

      // Multiple stop callers join one attempt. A busy control endpoint or an admission
      // reservation still defers retry, but no further requests are needed to recover.
      await Promise.all([
        assert.rejects(blueLane.relay.stop(), /REMOTE_STOP_UNKNOWN/),
        assert.rejects(blueLane.relay.stop(), /REMOTE_STOP_UNKNOWN/),
      ])
      const before = stop.mock.callCount()
      blueLane.activeControlRequests = 1
      t.mock.timers.tick(60_000)
      blueLane.activeControlRequests = 0
      blueLane.admitReservationUntil = Number.MAX_SAFE_INTEGER
      t.mock.timers.tick(60_000)
      assert.equal(stop.mock.callCount(), before)
      blueLane.admitReservationUntil = 0
      allowHostStop = true
      t.mock.timers.tick(60_000)
      assert.equal(stop.mock.callCount(), before + 1)
      await stop.mock.calls[before]!.result
      t.mock.timers.tick(250)
      await new Promise<void>((resolve) => setImmediate(resolve))
      await owner.tail
      assert.equal(owner.lane, undefined)
      assert.equal(existsSync(blueView), false)
      assert.equal(existsSync(blueOwnerEvidence), false)
      assert.equal(drainRelays.size, 1)
      assert.deepEqual(
        states.filter((s) => s.op === blueBackend.operationId).map((s) => s.state),
        ['running', 'unknown', 'released'],
      )
      t.mock.timers.tick(120_000)
      assert.equal(stop.mock.callCount(), before + 1, 'successful proof cancels retries')
      assert.equal(otherStop.mock.callCount(), 0)
      assert.equal(getInternalLane(blue, otherKey), other)
      assert.equal(other.relay.stopped, false)
      other.activeControlRequests = 0
    } finally {
      t.mock.timers.reset()
      allowHostStop = true
      await blue.drainOwnIdleAndOwnedLanes?.({ force: true })
      await blue.release('103')
    }
  } finally {
    rmSync(tmp, { recursive: true, force: true })
  }
})

test('OCV5-1022: fenced lane whose host.stop proves remoteStopped before rawStop rejects auto-cleans view & owner.json', async () => {
  const tmp = mkdtempSync('/tmp/l4-')
  const baseRoot = join(tmp, 'r')
  const { publicKeyring } = makeKeyring()
  const sessionKey = 'agent:main:webchat:dm:fenced_autoclean'
  const drainRelays = new Map<string, { readonly idle: boolean }>()
  let signalUnregistered!: () => void
  const unregistered = new Promise<void>((resolve) => { signalUnregistered = resolve })

  try {
    const blue = __createNonRootRemoteLaneRuntimeForTests({
      selfhost: true,
      env: ENV,
      financeFactory,
      hooks: {
        async place(req) {
          return makeV4Placement({
            operationId: randomUUID(),
            runId: randomUUID(),
            generation: '1',
            dockerId: req.dockerId,
            containerDbId: req.containerDbId,
            sessionKey: req.sessionKey,
            canonicalModel: req.canonicalModel,
          })
        },
        async onState() {},
        async onNativeThread() {},
        async onRemoteStart() {},
        registerDrainRelay(id, relay) {
          drainRelays.set(id, relay)
          return () => {
            drainRelays.delete(id)
            signalUnregistered()
          }
        },
      },
      configuration: () => ({
        baseRoot,
        controllerPath: '/unused/controller',
        ownerSlot: 'blue',
        ownerInstanceId: 'blue-1022-4',
        admitReservationMs: 0,
        v4HostFactory: (): RemotePoolHostPort => ({
          async preflight() {
            return { memoryOk: true, activeSessions: 0 }
          },
          async provision() {},
          open() {
            throw new Error('open unused')
          },
          async stop() {
            return { remoteStopped: true as const }
          },
        }),
      }),
    })!

    const handle = (await blue.prepare({
      uid: 912,
      containerDbId: '104',
      local: true,
      publicKeyring,
    }))!
    await blue.bindCreated(handle, DOCKER_1)
    await blue.activate(handle, DOCKER_1)

    const blueBackend = await blue.ensureLane({
      uid: 912,
      containerDbId: '104',
      sessionKey,
      canonicalModel: MODEL,
    })
    const blueLane = getInternalLane(blue, sessionKey)
    const blueView = join(handle.mountSource, blueBackend.operationId)

    // Simulate an interrupted turn where localStopped=false and waitLocalStop rejects immediately
    // after host.stop() proved remoteStopped=true.
    const internalRelay = blueLane.relay as unknown as {
      localStopped: boolean
      waitLocalStop: () => Promise<void>
      fence: (reason: string) => void
    }
    internalRelay.localStopped = false
    internalRelay.waitLocalStop = async () => {
      throw new Error('REMOTE_LOCAL_STOP_TIMEOUT')
    }

    const evidence = join(blueLane.dir, 'owner.json')
    assert.ok(existsSync(blueView) && existsSync(evidence))
    assert.equal(drainRelays.size, 1)
    internalRelay.fence('REMOTE_HOST_EXIT_UNKNOWN')

    // Unregistering drain and removing the view both precede unlinking owner.json.
    // Observe the actual auto-stop promise; never initiate a stop from the test.
    let timer: ReturnType<typeof setTimeout> | undefined
    try {
      await Promise.race([
        unregistered.then(() => {
          assert.ok(blueLane.stopping, 'the fence must initiate auto-stop')
          return blueLane.stopping
        }),
        new Promise<never>((_, reject) => {
          timer = setTimeout(() => reject(new Error('fenced lane auto-cleanup exceeded 3s')), 3_000)
        }),
      ])
    } finally {
      clearTimeout(timer)
    }

    assert.equal(existsSync(blueView), false, 'fenced lane view must auto-clean after remoteStopped proof')
    assert.equal(existsSync(evidence), false, 'evidence owner.json must auto-clean')
    assert.equal(drainRelays.size, 0, 'drain relay must unregister after auto-cleanup')
    assert.deepEqual(
      await blue.releaseSessionIfIdle?.(sessionKey, { operationId: blueBackend.operationId }),
      { status: 'not_found' },
    )

    await blue.release('104')
  } finally {
    rmSync(tmp, { recursive: true, force: true })
  }
})
