/**
 * Dual-slot concurrent ownership isolation, dynamic container adoption, cross-process handle
 * compatibility, fail-closed session handover, and slot-scoped lane draining (OCV5-855 / OCV5-928).
 * Migrated to `remote-driver-v4` after retiring legacy `cc5-interactive-v1` (`Cc5Relay`).
 */
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { generateKeyPairSync, randomBytes, randomUUID } from 'node:crypto'
import { once } from 'node:events'
import {
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs'
import { join } from 'node:path'
import { test } from 'node:test'
import {
  REMOTE_DRIVER_BACKEND,
  REMOTE_DRIVER_PROTOCOL_VERSION,
  remoteCanonicalSha256,
} from '@openclaude/protocol'
import {
  type Cc5PreparedContainer,
  type LaneOwnerMetadata,
  type PeerSessionHandoverInput,
  type PeerSessionHandoverResult,
  REMOTE_LANE_PEER_RELEASE_UNPROVEN,
  type RemoteDriverV4LanePlacement,
  type RemoteLaneHooks,
  type RemoteLanePlacement,
  type RemoteLaneRuntimePort,
  __createNonRootRemoteLaneRuntimeForTests,
  createRemoteLaneRuntime,
  isLivePeerOwnedLane,
  isProcessAliveWithStartTicks,
  isUnixSocketListening,
  readLaneOwnerFile,
  readProcessStartTicks,
  writeLaneOwnerFile,
} from '../remoteLaneRuntimeEntry.js'
import type { RemoteFinanceFactory } from '../remoteFinance.js'
import type { RemotePoolBinding, RemotePoolHostPort } from '../remotePool/types.js'

const MODEL = 'claude-opus-5-5-remote'
const DOCKER_1 = 'a'.repeat(64)
const DOCKER_2 = 'b'.repeat(64)
const DOCKER_3 = 'c'.repeat(64)
const HEX64 = 'd'.repeat(64)
const SESSION_A = 'agent:main:webchat:dm:dual_slot_a'
const SESSION_B = 'agent:main:webchat:dm:dual_slot_b'
const ENV = { OC_SELFHOST_CC5_T1555U_ENABLED: '1', OC_SELFHOST_CC5_T1555U_TEST_UID: '912' }

const financeFactory: RemoteFinanceFactory = () => ({
  async admit() {
    throw new Error('legacy admit unused in v4')
  },
  async admitV4() {
    return {
      requestId: 'dual-slot-v4-req',
      async beforeHostStart() {},
      async beforeDispatch() {},
      async bindNativeThread() {
        return null
      },
      async terminal() {
        return { state: 'proven', requestId: 'dual-slot-v4-req' }
      },
      async abandonUndispatched() {
        return { state: 'proven', requestId: 'dual-slot-v4-abandon' }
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
        observedAt: '2026-11-28T00:00:00.000Z',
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

interface SlotFixture {
  readonly runtime: RemoteLaneRuntimePort
  readonly places: Array<Record<string, unknown>>
  readonly states: Array<[string, string]>
  readonly events: string[]
  readonly drainRelays: Map<string, { readonly idle: boolean }>
  readonly lane: (
    sessionKey?: string,
    containerDbId?: string,
  ) => ReturnType<RemoteLaneRuntimePort['ensureLane']>
  readonly container: (
    containerDbId: string,
    dockerId: string,
    publicKeyring: string,
  ) => Promise<Cc5PreparedContainer>
}

function createSlotFixture(options: {
  baseRoot: string
  ownerSlot?: string
  ownerInstanceId?: string
  failStop?: boolean | (() => boolean)
  admitReservationMs?: number
  isProcessAlive?: (pid: number, expectedStartTicks: string | null) => boolean
  isSocketListening?: (sockPath: string) => boolean
  peerSessionHandover?: (input: PeerSessionHandoverInput) => Promise<PeerSessionHandoverResult>
  fixedOperationIds?: Map<string, string>
}): SlotFixture {
  const places: Array<Record<string, unknown>> = []
  const states: Array<[string, string]> = []
  const events: string[] = []
  const drainRelays = new Map<string, { readonly idle: boolean }>()
  let generationSeq = 0

  const hooks: RemoteLaneHooks = {
    async place(req) {
      places.push({ ...req })
      const operationId = options.fixedOperationIds?.get(req.sessionKey) ?? randomUUID()
      generationSeq += 1
      return makeV4Placement({
        operationId,
        runId: randomUUID(),
        generation: String(generationSeq),
        dockerId: req.dockerId,
        containerDbId: req.containerDbId,
        sessionKey: req.sessionKey,
        canonicalModel: req.canonicalModel,
      })
    },
    async onState(operationId, state) {
      states.push([operationId, state])
    },
    async onNativeThread() {},
    async onRemoteStart() {},
    registerDrainRelay(id, relay) {
      drainRelays.set(id, relay)
      return () => {
        if (drainRelays.get(id) === relay) drainRelays.delete(id)
      }
    },
  }

  const factory =
    process.getuid?.() === 0 ? createRemoteLaneRuntime : __createNonRootRemoteLaneRuntimeForTests

  const runtime = factory({
    selfhost: true,
    env: ENV,
    financeFactory,
    hooks,
    configuration: () => ({
      baseRoot: options.baseRoot,
      controllerPath: '/unused/controller',
      ownerSlot: options.ownerSlot,
      ownerInstanceId: options.ownerInstanceId,
      admitReservationMs: options.admitReservationMs,
      isProcessAlive: options.isProcessAlive,
      isSocketListening: options.isSocketListening,
      peerSessionHandover: options.peerSessionHandover,
      v4HostFactory: (placement): RemotePoolHostPort => ({
        async preflight() {
          return { memoryOk: true, activeSessions: 0 }
        },
        async provision() {
          events.push(`provision:${placement.binding.operationId}`)
        },
        open() {
          throw new Error('open unused in ownership unit test')
        },
        async stop() {
          events.push(`stop:${placement.binding.operationId}`)
          const fail =
            typeof options.failStop === 'function' ? options.failStop() : options.failStop
          if (fail) throw new Error('fixture stop failed')
          return { remoteStopped: true as const }
        },
      }),
    }),
  })!

  return {
    runtime,
    places,
    states,
    events,
    drainRelays,
    async container(containerDbId: string, dockerId: string, publicKeyring: string) {
      const handle = (await runtime.prepare({
        uid: 912,
        containerDbId,
        local: true,
        publicKeyring,
      }))!
      await runtime.bindCreated(handle, dockerId)
      await runtime.activate(handle, dockerId)
      return handle
    },
    async lane(sessionKey = SESSION_A, containerDbId = '91') {
      return runtime.ensureLane({
        uid: 912,
        containerDbId,
        sessionKey,
        canonicalModel: MODEL,
      })
    },
  }
}

test('cc5LaneOwnership: /proc start ticks, PID wrap-around guard, atomic 0o600 owner.json, and live peer detection', async () => {
  const dir = mkdtempSync('/tmp/oc-s1-own-')
  try {
    const myTicks = readProcessStartTicks(process.pid)
    if (process.platform === 'linux') {
      assert.ok(myTicks && /^\d+$/.test(myTicks), 'current process has numeric /proc starttime ticks')
      assert.equal(isProcessAliveWithStartTicks(process.pid, myTicks), true)
      assert.equal(isProcessAliveWithStartTicks(process.pid, `${myTicks}999`), false)
    }
    assert.equal(isProcessAliveWithStartTicks(process.pid, null), true)
    assert.equal(isProcessAliveWithStartTicks(0, null), false)
    assert.equal(isProcessAliveWithStartTicks(-5, null), false)
    assert.equal(readProcessStartTicks(0), null)
    assert.equal(readProcessStartTicks(-1), null)
    assert.equal(isUnixSocketListening(join(dir, 'missing.sock')), false)

    const child = spawn(process.execPath, ['-e', 'process.exit(0)'])
    const deadPid = child.pid!
    await once(child, 'exit')
    assert.equal(isProcessAliveWithStartTicks(deadPid, null), false)

    const meta: LaneOwnerMetadata = {
      version: 1,
      slot: 'blue',
      instanceId: 'blue-inst-1',
      pid: process.pid,
      pidStartTicks: myTicks,
      sessionKey: SESSION_A,
      operationId: randomUUID(),
      generation: '1',
      createdAt: Date.now(),
    }
    writeLaneOwnerFile(dir, meta)
    const ownerPath = join(dir, 'owner.json')
    const st = lstatSync(ownerPath)
    assert.equal(st.mode & 0o777, 0o600)
    assert.deepEqual(readdirSync(dir), ['owner.json'])
    assert.deepEqual(readLaneOwnerFile(dir), meta)

    assert.deepEqual(isLivePeerOwnedLane(dir, 'blue', 'blue-inst-1'), {
      livePeer: false,
      owner: meta,
    })
    assert.deepEqual(isLivePeerOwnedLane(dir, 'green', 'green-inst-1'), {
      livePeer: true,
      owner: meta,
    })
    assert.deepEqual(isLivePeerOwnedLane(dir, 'blue', 'blue-inst-2'), {
      livePeer: true,
      owner: meta,
    })
    assert.deepEqual(isLivePeerOwnedLane(dir, 'green', 'green-inst-1', () => false), {
      livePeer: false,
      owner: meta,
    })

    if (process.platform === 'linux' && myTicks) {
      const wrappedDir = join(dir, 'wrapped')
      mkdirSync(wrappedDir, { mode: 0o700 })
      const wrappedMeta: LaneOwnerMetadata = { ...meta, pidStartTicks: `${myTicks}123` }
      writeLaneOwnerFile(wrappedDir, wrappedMeta)
      assert.deepEqual(isLivePeerOwnedLane(wrappedDir, 'green', 'green-inst-1'), {
        livePeer: false,
        owner: wrappedMeta,
      })
    }

    const badDir = join(dir, 'bad')
    mkdirSync(badDir, { mode: 0o700 })
    writeFileSync(join(badDir, 'owner.json'), '{"version":2}')
    assert.equal(readLaneOwnerFile(badDir), null)

    const symDir = join(dir, 'sym')
    mkdirSync(symDir, { mode: 0o700 })
    symlinkSync(ownerPath, join(symDir, 'owner.json'))
    assert.equal(readLaneOwnerFile(symDir), null)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test(
  'production createRemoteLaneRuntime keeps strict root-only enforcement when non-root',
  { skip: process.getuid?.() === 0 },
  () => {
    const dir = mkdtempSync('/tmp/oc-s1-noroot-')
    try {
      assert.throws(
        () =>
          createRemoteLaneRuntime({
            selfhost: true,
            env: ENV,
            financeFactory,
            hooks: {
              place: async () => {
                throw new Error('unused')
              },
            },
            configuration: () => ({
              baseRoot: join(dir, 'r'),
              controllerPath: '/unused/controller',
              ownerSlot: 'blue',
            }),
          }),
        /CC5_FRESH_CONTAINER_BINDING_REJECTED/,
      )
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  },
)

test('dual-slot adopt preserves live v4 peer lanes while cleaning dead orphans; cross-process handle and handover work', async () => {
  const tmp = mkdtempSync('/tmp/s1a-')
  const baseRoot = join(tmp, 'r')
  const { publicKeyring } = makeKeyring()
  try {
    const blue = createSlotFixture({
      baseRoot,
      ownerSlot: 'blue',
      ownerInstanceId: 'blue-1',
      admitReservationMs: 0,
    })
    const handle = await blue.container('91', DOCKER_1, publicKeyring)
    const blueLane = await blue.lane(SESSION_A, '91')
    assert.equal(blueLane.kind, REMOTE_DRIVER_BACKEND)

    const blueViewDir = join(handle.mountSource, blueLane.operationId)
    const owner = readLaneOwnerFile(blueViewDir)
    assert.ok(owner)
    assert.equal(owner.slot, 'blue')
    assert.equal(owner.instanceId, 'blue-1')
    assert.equal(owner.sessionKey, SESSION_A)
    assert.equal(lstatSync(join(blueViewDir, 'owner.json')).mode & 0o777, 0o600)

    // Plant dead-peer orphan in view/.
    const deadPeerOp = randomUUID()
    mkdirSync(join(handle.mountSource, deadPeerOp), { recursive: true, mode: 0o700 })
    writeLaneOwnerFile(join(handle.mountSource, deadPeerOp), {
      version: 1,
      slot: 'blue',
      instanceId: 'blue-old',
      pid: process.pid,
      pidStartTicks: '999999999999',
      sessionKey: 'agent:main:webchat:dm:dead',
      operationId: deadPeerOp,
      generation: '1',
      createdAt: Date.now() - 60_000,
    })

    // Green boots up sharing baseRoot and adopts asynchronously on first call.
    const green = createSlotFixture({
      baseRoot,
      ownerSlot: 'green',
      ownerInstanceId: 'green-1',
      admitReservationMs: 0,
    })
    const greenLane = await green.lane(SESSION_B, '91')
    assert.equal(greenLane.kind, REMOTE_DRIVER_BACKEND)
    assert.equal(existsSync(blueViewDir), true, 'live peer view lane preserved')
    assert.equal(existsSync(join(handle.mountSource, deadPeerOp)), false, 'dead orphan cleaned')
    assert.equal(readLaneOwnerFile(join(handle.mountSource, greenLane.operationId))?.slot, 'green')
    assert.equal(green.runtime.hasLivePeerOwnedLane?.({ containerDbId: '91' }), true)

    // Same-sessionKey handover without callback fails closed.
    await assert.rejects(green.lane(SESSION_A, '91'), /REMOTE_POOL_DRAINING_RETRY_LATER/)

    // Fail-closed release when live peer still owns a lane on this container.
    await assert.rejects(
      green.runtime.release('91', DOCKER_1),
      new RegExp(REMOTE_LANE_PEER_RELEASE_UNPROVEN),
    )

    // Container 92: cross-process handle + same-sessionKey handover with callback releasing blue succeeds.
    const handle92 = (await blue.runtime.prepare({
      uid: 912,
      containerDbId: '92',
      local: true,
      publicKeyring,
    }))!
    const rpcHandle92: Cc5PreparedContainer = JSON.parse(JSON.stringify(handle92))
    await assert.rejects(
      green.runtime.bindCreated({ containerDbId: '92', mountSource: '/tmp/evil' }, DOCKER_2),
      /CC5_FRESH_CONTAINER_BINDING_REJECTED/,
    )
    await green.runtime.bindCreated(rpcHandle92, DOCKER_2)
    await blue.runtime.activate(handle92, DOCKER_2)
    const blueLane92 = await blue.lane(SESSION_A, '92')
    assert.equal(blueLane92.kind, REMOTE_DRIVER_BACKEND)
    const greenHandover = createSlotFixture({
      baseRoot,
      ownerSlot: 'green',
      ownerInstanceId: 'green-2',
      admitReservationMs: 0,
      peerSessionHandover: async ({ sessionKey, operationId }) => {
        const res = await blue.runtime.releaseSessionIfIdle?.(sessionKey, { operationId })
        return res?.status === 'released' ? 'released' : 'busy'
      },
    })
    const handedOver = await greenHandover.lane(SESSION_A, '92')
    assert.equal(handedOver.kind, REMOTE_DRIVER_BACKEND)
    const lane92 = await green.lane(SESSION_B, '92')
    assert.equal(lane92.kind, REMOTE_DRIVER_BACKEND)

    await blue.runtime.drainOwnIdleAndOwnedLanes?.({ force: true })
    await green.runtime.drainOwnIdleAndOwnedLanes?.({ force: true })
    await greenHandover.runtime.drainOwnIdleAndOwnedLanes?.({ force: true })
    await blue.runtime.release('91')
    await blue.runtime.release('92')
  } finally {
    rmSync(tmp, { recursive: true, force: true })
  }
})

test('retiring legacy cc5-interactive-v1 placement rejects fail-closed with REMOTE_LANE_UNAVAILABLE', async () => {
  const tmp = mkdtempSync('/tmp/s1r-')
  const baseRoot = join(tmp, 'r')
  const { publicKeyring } = makeKeyring()
  try {
    const runtime = __createNonRootRemoteLaneRuntimeForTests({
      selfhost: true,
      env: ENV,
      financeFactory,
      hooks: {
        async place(req) {
          return {
            target: {
              host: 'node.example',
              port: 22,
              user: 'box',
              keyPath: '/unused',
              knownHostsPath: '/unused',
              controllerSha256: '0'.repeat(64),
              taskRootPrefix: '/home/box/oc-agentremote-',
              upstreamModel: 'claude-sonnet-5',
            },
            taskRoot: '/home/box/oc-agentremote-legacy',
            operationId: randomUUID(),
            runId: randomUUID(),
            provisionPacket: Buffer.from('{}'),
          }
        },
      },
      configuration: () => ({
        baseRoot,
        controllerPath: '/unused/controller',
        v4HostFactory: () => {
          throw new Error('should not be reached')
        },
      }),
    })!
    const handle = (await runtime.prepare({
      uid: 912,
      containerDbId: '99',
      local: true,
      publicKeyring,
    }))!
    await runtime.bindCreated(handle, DOCKER_3)
    await runtime.activate(handle, DOCKER_3)
    await assert.rejects(
      runtime.ensureLane({
        uid: 912,
        containerDbId: '99',
        sessionKey: SESSION_A,
        canonicalModel: MODEL,
      }),
      /REMOTE_LANE_UNAVAILABLE/,
    )
    await runtime.release('99')
  } finally {
    rmSync(tmp, { recursive: true, force: true })
  }
})

test('concurrent dynamic container adoption reuses unique ContainerState and proves stop on all lanes before directory cleanup', async () => {
  const tmp = mkdtempSync('/tmp/s1c-')
  const baseRoot = join(tmp, 'r')
  const { publicKeyring } = makeKeyring()
  try {
    const blue = createSlotFixture({
      baseRoot,
      ownerSlot: 'blue',
      ownerInstanceId: 'blue-1',
      admitReservationMs: 0,
    })
    const stopOrderLog: string[] = []
    const box93: { handle?: Cc5PreparedContainer } = {}
    const green = __createNonRootRemoteLaneRuntimeForTests({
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
        ownerSlot: 'green',
        ownerInstanceId: 'green-concurrent-1',
        admitReservationMs: 0,
        v4HostFactory: (placement): RemotePoolHostPort => ({
          async preflight() {
            return { memoryOk: true, activeSessions: 0 }
          },
          async provision() {},
          open() {
            throw new Error('open unused')
          },
          async stop() {
            // Control directory MUST still exist while every running lane proves stop!
            assert.equal(existsSync(box93.handle!.mountSource), true, 'mountSource deleted before lane stop completed')
            stopOrderLog.push(`stop:${placement.binding.operationId}`)
            return { remoteStopped: true as const }
          },
        }),
      }),
    })!

    // Prepare + activate container 93 on blue AFTER green initialized -> green has NOT adopted 93 yet.
    box93.handle = await blue.container('93', DOCKER_1, publicKeyring)
    assert.equal(existsSync(box93.handle.mountSource), true)

    // Fire 3 concurrent ensureLane calls on green while container 93 is absent from green.containers.
    const [bA, bB, bC] = await Promise.all([
      green.ensureLane({ uid: 912, containerDbId: '93', sessionKey: SESSION_A, canonicalModel: MODEL }),
      green.ensureLane({ uid: 912, containerDbId: '93', sessionKey: SESSION_B, canonicalModel: MODEL }),
      green.ensureLane({
        uid: 912,
        containerDbId: '93',
        sessionKey: 'agent:main:webchat:dm:dual_slot_c',
        canonicalModel: MODEL,
      }),
    ])
    assert.equal(bA.kind, REMOTE_DRIVER_BACKEND)
    assert.equal(bB.kind, REMOTE_DRIVER_BACKEND)
    assert.equal(bC.kind, REMOTE_DRIVER_BACKEND)

    // Verify single canonical ContainerState instance across all 3 active lanes.
    const internalGreen = green as unknown as {
      containers: Map<string, unknown>
      chats: Map<string, { lane?: { container: unknown } }>
    }
    const canonicalState = internalGreen.containers.get('93')
    assert.ok(canonicalState)
    for (const sk of [SESSION_A, SESSION_B, 'agent:main:webchat:dm:dual_slot_c']) {
      assert.equal(internalGreen.chats.get(sk)?.lane?.container, canonicalState)
    }

    // Release container 93 on green: ALL 3 lanes must prove stop BEFORE mountSource is deleted.
    await green.release('93', DOCKER_1)
    assert.equal(stopOrderLog.length, 3, 'all 3 adopted lanes must complete stop proof during release')
    assert.deepEqual(
      new Set(stopOrderLog),
      new Set([`stop:${bA.operationId}`, `stop:${bB.operationId}`, `stop:${bC.operationId}`]),
    )
    assert.equal(existsSync(box93.handle.mountSource), false, 'mountSource must be removed after all stops succeed')
  } finally {
    rmSync(tmp, { recursive: true, force: true })
  }
})
