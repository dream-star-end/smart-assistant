/**
 * Remote lane runtime (`remote-driver-v4`): real directories, ownership, Unix sockets and a real
 * signed admission through a lane's relay; SSH transport is mocked via `v4HostFactory` (plus real
 * `RemotePoolSshHost.forLocalSandbox` + `controller.py` + `cc.py` in the OCV5-780 drain proof).
 */
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { createHash, generateKeyPairSync, randomBytes, randomUUID, sign } from 'node:crypto'
import { once } from 'node:events'
import {
  chmodSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  writeFileSync,
} from 'node:fs'
import { join } from 'node:path'
import { PassThrough } from 'node:stream'
import { after, test } from 'node:test'
import { fileURLToPath } from 'node:url'
import {
  __createNonRootRemoteLaneRuntimeForTests,
  createRemoteLaneRuntime,
  type RemoteDriverV4LanePlacement,
  type RemoteLaneHooks,
  type RemoteLanePlacement,
} from '@openclaude/gateway/cc5-container-runtime'
import type { RemoteFinanceFactory } from '@openclaude/gateway/remote-finance'
import {
  DriverWorkerClient,
  RemotePoolSshHost,
  remotePoolBackendOf,
  remotePoolControlRequest,
  type RemotePoolBinding,
  type RemotePoolHostPort,
} from '@openclaude/gateway/remote-pool'
import {
  MODEL_AUTHORITY_VERSION,
  REMOTE_DRIVER_BACKEND,
  REMOTE_DRIVER_PROTOCOL_VERSION,
  authoritySigningInput,
  encodeAuthorityEnvelope,
  encodeTurnLeaseEnvelope,
  remoteCanonicalSha256,
  turnLeaseSigningInput,
  verifyAuthority,
  type ModelAuthorityPayload,
  type TurnLease,
} from '@openclaude/protocol'

const root = process.getuid?.() === 0
const MODEL = 'claude-opus-5-5-remote'
const DOCKER = 'a'.repeat(64)
const HEX64 = 'd'.repeat(64)
const SESSION = 'agent:main:webchat:dm:fixture_chat1'
const env = { OC_SELFHOST_CC5_T1555U_ENABLED: '1', OC_SELFHOST_CC5_T1555U_TEST_UID: '912' }

let sharedCcWorker: DriverWorkerClient | undefined
let sharedCcInfoPromise: ReturnType<DriverWorkerClient['info']> | undefined
async function getSharedCcInfo() {
  sharedCcWorker ??= new DriverWorkerClient()
  sharedCcInfoPromise ??= sharedCcWorker.info('cc')
  return await sharedCcInfoPromise
}
after(async () => {
  await sharedCcWorker?.close().catch(() => {})
})

const financeFactory: RemoteFinanceFactory = () => ({
  async admit() {
    throw new Error('legacy v1 admit unused')
  },
  async admitV4() {
    return {
      requestId: 'fixture-only-request',
      async beforeHostStart() {},
      async beforeDispatch() {},
      async bindNativeThread() {
        return null
      },
      async abandonUndispatched() {
        return { state: 'proven', requestId: 'fixture-only-request', disposition: 'waived_zero' }
      },
      async terminal() {
        return { state: 'proven', requestId: 'fixture-only-request', disposition: 'settled' }
      },
      async stop() {},
    }
  },
})

function makeV4Placement(input: {
  operationId: string
  runId: string
  generation: string
  dockerId: string
  containerDbId: string
  sessionKey: string
  canonicalModel: string
  profileId: string
  driverDigest: string
  coreDigest: string
  driverVersion: string
}): RemoteLanePlacement {
  const upstreamModel = input.canonicalModel.replace(/-remote$/, '')
  const sshTarget = Object.freeze({
    host: 'node.example',
    port: 22,
    user: 'box',
    keyPath: '/unused',
    knownHostsPath: '/unused',
    driverId: 'cc',
    engineId: 'cc',
    controllerSha256: '0'.repeat(64),
    taskRootPrefix: '/home/box/oc-remotedrv-',
    upstreamModel,
  })
  const taskRoot = `/home/box/oc-remotedrv-cc-${input.operationId.replaceAll('-', '').slice(0, 24)}-g${input.generation}`
  const manifest = Object.freeze({
    version: REMOTE_DRIVER_PROTOCOL_VERSION,
    root: taskRoot,
    driverId: 'cc',
    engineId: 'cc',
    operationId: input.operationId,
    runId: input.runId,
    generation: input.generation,
    profileId: '11111111-1111-4111-8111-111111111111',
    authEpoch: 'epoch-1',
    model: upstreamModel,
    driverDigest: input.driverDigest,
    coreDigest: input.coreDigest,
  })
  const binding: Readonly<RemotePoolBinding> = Object.freeze({
    version: REMOTE_DRIVER_PROTOCOL_VERSION,
    backendKind: REMOTE_DRIVER_BACKEND,
    canonicalModel: input.canonicalModel,
    upstreamModel,
    driverId: 'cc',
    engineId: 'cc',
    authorityEngine: 'ccb',
    driverVersion: input.driverVersion,
    driverDigest: input.driverDigest,
    coreDigest: input.coreDigest,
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
      driverContext: { initialSessionUuid: '11111111-2222-4333-8444-555555555555' },
      verifiedProbe: Object.freeze({
        schemaVersion: REMOTE_DRIVER_PROTOCOL_VERSION,
        engineId: 'cc',
        driverId: 'cc',
        driverVersion: input.driverVersion,
        source: 'cc:probe',
        freshness: 'cli-observed' as const,
        authPresent: true,
        accountObserved: true,
        cliVersion: '2.1.316',
        cliSha256: HEX64,
        models: Object.freeze([
          {
            upstreamModelId: upstreamModel,
            displayName: upstreamModel,
            supportedEfforts: ['low', 'medium', 'high'],
            defaultEffort: 'medium',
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
    provisionPacket: Buffer.from('{"fixture":true}'),
    profileId: input.profileId,
    v4,
  }
}

async function fixture(
  options: {
    failStop?: boolean
    failPlace?: boolean
    baseRoot?: string
    holdPlace?: Promise<void>
    enforcePlacementState?: boolean
    capacity?: number
    profileOf?: (sessionKey: string) => string
  } = {},
) {
  const ccInfo = await getSharedCcInfo()
  const profileOf = options.profileOf ?? (() => 'profile-1')
  const dir = options.baseRoot ? undefined : mkdtempSync('/tmp/cl-')
  const baseRoot = options.baseRoot ?? join(dir!, 'r')
  const key = generateKeyPairSync('ed25519')
  const publicKeyring = `fixture-key:${(key.publicKey.export({ format: 'jwk' }) as { x: string }).x}`
  const events: string[] = []
  const states: Array<[string, string]> = []
  let placed!: () => void
  const firstPlacement = new Promise<void>((resolve) => { placed = resolve })
  const waitForPlacement = async (request: Promise<unknown>) => {
    let timer: ReturnType<typeof setTimeout> | undefined
    try {
      await Promise.race([
        firstPlacement,
        request.then(() => assert.fail('lane resolved before placement')),
        new Promise<never>((_, reject) => {
          timer = setTimeout(() => reject(new Error('lane placement never started')), 3_000)
        }),
      ])
    } finally {
      clearTimeout(timer)
    }
  }
  const places: Array<Record<string, unknown>> = []
  const opIdBySession = new Map<string, string>()
  const genBySession = new Map<string, number>()
  const persisted = new Map<string, string>()
  const drainRelays = new Map<string, { readonly idle: boolean }>()

  const hooks: RemoteLaneHooks = {
    async place(request) {
      if (
        options.enforcePlacementState &&
        persisted.get(request.sessionKey) !== undefined &&
        persisted.get(request.sessionKey) !== 'released'
      ) {
        throw new Error('REMOTE_LANE_STOP_UNPROVEN')
      }
      const profile = profileOf(request.sessionKey)
      if (
        options.capacity !== undefined &&
        [...persisted].filter(
          ([k, state]) => k !== request.sessionKey && profileOf(k) === profile && state !== 'released',
        ).length >= options.capacity
      ) {
        throw Object.assign(new Error('REMOTE_LANE_CAPACITY_EXHAUSTED'), { profiles: [profile] })
      }
      places.push({ ...request })
      persisted.set(request.sessionKey, 'preparing')
      let opId = opIdBySession.get(request.sessionKey)
      if (!opId) {
        opId = randomUUID()
        opIdBySession.set(request.sessionKey, opId)
      }
      const gen = (genBySession.get(request.sessionKey) ?? 0) + 1
      genBySession.set(request.sessionKey, gen)
      events.push(`place:${opId}`)
      placed()
      await options.holdPlace
      if (options.failPlace) throw new Error('fixture node unreachable')
      return makeV4Placement({
        operationId: opId,
        runId: randomUUID(),
        generation: String(gen),
        dockerId: request.dockerId,
        containerDbId: request.containerDbId,
        sessionKey: request.sessionKey,
        canonicalModel: request.canonicalModel,
        profileId: profile,
        driverDigest: ccInfo.driverDigest,
        coreDigest: ccInfo.coreDigest,
        driverVersion: ccInfo.driverVersion,
      })
    },
    onState(operationId, state) {
      states.push([operationId, state])
      for (const [sKey, id] of opIdBySession) {
        if (id === operationId) persisted.set(sKey, state)
      }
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

  const factory = root ? createRemoteLaneRuntime : __createNonRootRemoteLaneRuntimeForTests
  const runtime = factory({
    selfhost: true,
    env,
    financeFactory,
    hooks,
    configuration: () => ({
      baseRoot,
      controllerPath: '/unused/controller',
      v4HostFactory: (placement): RemotePoolHostPort => {
        const b = placement.binding
        return {
          async preflight() {
            return { memoryOk: true, activeSessions: 0 }
          },
          async provision() {
            events.push(`provision:${b.operationId}`)
          },
          open(role) {
            const stdin = new PassThrough()
            const stdout = new PassThrough()
            const stderr = new PassThrough()
            const child = Object.assign(new PassThrough(), {
              stdin,
              stdout,
              stderr,
              kill: () => true,
            }) as any
            if (role === 'tool-socket') {
              setImmediate(() => {
                stdout.write(
                  `${JSON.stringify({
                    version: 4,
                    driverId: b.driverId,
                    engineId: b.engineId,
                    kind: 'socket-ready',
                    operationId: b.operationId,
                    runId: b.runId,
                    generation: b.generation,
                  })}\n`,
                )
              })
            } else {
              events.push(`start:${b.operationId}`)
              setImmediate(() => {
                stdout.write(
                  `${JSON.stringify({
                    version: 4,
                    seq: 1,
                    kind: 'ready',
                    driverId: b.driverId,
                    engineId: b.engineId,
                    operationId: b.operationId,
                    runId: b.runId,
                    generation: b.generation,
                    profileId: b.profileId,
                    authEpoch: b.authEpoch,
                  })}\n`,
                )
                const initFrame = Buffer.from(
                  `${JSON.stringify({
                    type: 'system',
                    subtype: 'init',
                    session_id: '11111111-2222-4333-8444-555555555555',
                    model: b.upstreamModel,
                    tools: ['mcp__ocbridge__NoopTool'],
                  })}\n`,
                  'utf8',
                )
                stdout.write(
                  `${JSON.stringify({
                    version: 4,
                    seq: 2,
                    kind: 'stdout',
                    frameSeq: 1,
                    frameSha256: createHash('sha256').update(initFrame).digest('hex'),
                    rawB64: initFrame.toString('base64'),
                    driverId: b.driverId,
                    engineId: b.engineId,
                    operationId: b.operationId,
                    runId: b.runId,
                    generation: b.generation,
                    profileId: b.profileId,
                    authEpoch: b.authEpoch,
                  })}\n`,
                )
              })
            }
            return child
          },
          async stop() {
            events.push(`stop:${b.operationId}`)
            if (options.failStop) throw new Error('fixture remote exit unknown')
            return { remoteStopped: true as const }
          },
        }
      },
    }),
  })!

  const container = async (containerDbId = '91') => {
    const handle = (await runtime.prepare({
      uid: 912,
      containerDbId,
      local: true,
      publicKeyring,
    }))!
    await runtime.bindCreated(handle, DOCKER)
    await runtime.activate(handle, DOCKER)
    return handle
  }
  const lane = (sessionKey = SESSION, canonicalModel = MODEL, containerDbId = '91') =>
    runtime.ensureLane({ uid: 912, containerDbId, sessionKey, canonicalModel })
  return {
    dir,
    baseRoot,
    runtime,
    key,
    publicKeyring,
    events,
    states,
    places,
    waitForPlacement,
    drainRelays,
    container,
    lane,
    async cleanup() {
      options.failStop = false
      await runtime.release('91').catch(() => {})
      await runtime.release('92').catch(() => {})
      if (dir) rmSync(dir, { recursive: true, force: true })
    },
  }
}

function admission(key: ReturnType<typeof generateKeyPairSync>, b: RemotePoolBinding) {
  const containerId = Number(b.containerDbId)
  const now = Date.now()
  const authorityTurnId = randomBytes(16).toString('hex')
  const turnKey = randomBytes(32).toString('hex')
  const a: ModelAuthorityPayload = {
    v: MODEL_AUTHORITY_VERSION,
    keyId: 'fixture-key',
    uid: 912,
    containerId,
    authorityTurnId,
    billingRequestId: 'fixture-only-request',
    connectionChallenge: 'fixture-connection',
    canonicalModel: b.canonicalModel,
    engine: 'ccb',
    executionBackend: remotePoolBackendOf(b),
    securityEpoch: 1,
    executionRevision: 'fixture-r1',
    issuedAt: now,
    expiresAt: now + 60_000,
    executionDescriptor: {
      capabilityProfile: {},
      capabilitySchemaVersion: 1,
      contextWindow: 200_000,
      supportedEfforts: ['low', 'medium', 'high'],
      supportsVision: false,
    },
  }
  const lease: TurnLease = {
    v: a.v,
    keyId: a.keyId,
    uid: a.uid,
    containerId: a.containerId,
    authorityTurnId: a.authorityTurnId,
    connectionChallenge: a.connectionChallenge,
    canonicalModel: a.canonicalModel,
    securityEpoch: a.securityEpoch,
    issuedAt: now,
    expiresAt: now + 120_000,
  }
  const scope = {
    capability: b.capability,
    operationId: b.operationId,
    sessionKey: b.sessionKey,
    uid: b.uid,
    containerDbId: b.containerDbId,
    dockerId: b.dockerId,
    generation: b.generation,
    driverId: b.driverId,
    engineId: b.engineId,
  }
  return {
    scope,
    authorityTurnId,
    turnKey,
    admitBody: {
      ...scope,
      turnKey,
      authority: encodeAuthorityEnvelope(a, sign(null, authoritySigningInput(a), key.privateKey)),
      lease: encodeTurnLeaseEnvelope(lease, sign(null, turnLeaseSigningInput(lease), key.privateKey)),
      catalog: { tools: [{ name: 'NoopTool', description: 'noop', inputSchema: { type: 'object' } }] },
    },
  }
}

async function admitAndProveLocalStopOnClose(
  key: ReturnType<typeof generateKeyPairSync>,
  mountSource: string,
  operationId: string,
) {
  const view = join(mountSource, operationId)
  const b = JSON.parse(readFileSync(join(view, 'binding.json'), 'utf8')) as RemotePoolBinding
  const socket = join(view, 'relay.sock')
  const adm = admission(key, b)
  const reply = await remotePoolControlRequest('/admit', adm.admitBody, socket)
  assert.equal(reply.ready, true)
  return {
    binding: b,
    socket,
    ...adm,
  }
}

test('OFF, invalid UID and nonselfhost never read configuration or create a runtime', () => {
  for (const [selfhost, policy] of [
    [true, {}],
    [false, env],
    [true, { ...env, OC_SELFHOST_CC5_T1555U_TEST_UID: 'all' }],
    [true, { ...env, OC_SELFHOST_CC5_T1555U_ENABLED: 'true' }],
  ] as const) {
    assert.equal(
      createRemoteLaneRuntime({
        selfhost,
        env: policy,
        financeFactory,
        hooks: {
          place: () => {
            throw new Error('never')
          },
        },
        configuration: () => {
          throw new Error('must never read configuration')
        },
      }),
      undefined,
    )
  }
})

test('a container view holds only the public ring; no lane exists until a chat asks for one', async () => {
  const f = await fixture()
  try {
    await assert.rejects(f.lane(), /REMOTE_LANE_UNAVAILABLE/, 'no container yet')
    const handle = (await f.runtime.prepare({
      uid: 912,
      containerDbId: '91',
      local: true,
      publicKeyring: f.publicKeyring,
    }))!
    assert.equal(
      await f.runtime.prepare({
        uid: 913,
        containerDbId: '92',
        local: true,
        publicKeyring: f.publicKeyring,
      }),
      null,
    )
    await assert.rejects(f.lane(), /REMOTE_LANE_UNAVAILABLE/, 'prepared, not yet active')
    await f.runtime.bindCreated(handle, DOCKER)
    await f.runtime.activate(handle, DOCKER)
    assert.deepEqual(readdirSync(handle.mountSource), ['authority-public.json'])
    if (root) {
      const st = lstatSync(join(handle.mountSource, 'authority-public.json'))
      assert.deepEqual([st.uid, st.gid, st.mode & 0o777], [0, 1000, 0o640])
    }
    assert.deepEqual(f.places, [])
    assert.deepEqual(f.events, [])
  } finally {
    await f.cleanup()
  }
})

test('a chat lane is placed, its node root prepared, and a real signed admission through its relay reaches the host', async () => {
  const f = await fixture()
  try {
    const handle = await f.container()
    const backend = await f.lane()
    assert.equal(backend.kind, REMOTE_DRIVER_BACKEND)
    assert.equal(backend.sessionKey, SESSION)
    assert.deepEqual(f.places, [
      {
        uid: 912,
        containerDbId: '91',
        sessionKey: SESSION,
        canonicalModel: MODEL,
        dockerId: DOCKER,
      },
    ])
    const view = join(handle.mountSource, backend.operationId)
    const b = JSON.parse(readFileSync(join(view, 'binding.json'), 'utf8')) as RemotePoolBinding
    assert.deepEqual(
      [b.canonicalModel, b.sessionKey, b.operationId, b.containerDbId, b.dockerId, b.uid],
      [MODEL, SESSION, backend.operationId, '91', DOCKER, '912'],
    )
    if (root) {
      for (const [p, owner, mode] of [
        [join(view, 'binding.json'), 0, 0o640],
        [join(view, 'relay.sock'), 1000, 0o600],
      ] as const) {
        const st = lstatSync(p)
        assert.deepEqual([st.uid, st.mode & 0o777], [owner, mode], p)
      }
      const check =
        "const fs=require('node:fs');process.chdir(process.argv[1]);process.setgid(1000);process.setuid(1000);" +
        "process.stdout.write(JSON.parse(fs.readFileSync(process.argv[2]+'/binding.json')).operationId)"
      assert.equal(
        execFileSync(process.execPath, ['-e', check, handle.mountSource, backend.operationId], {
          encoding: 'utf8',
        }),
        backend.operationId,
      )
    }
    const socket = join(view, 'relay.sock')
    const wrongUid = admission(f.key, b)
    await assert.rejects(
      remotePoolControlRequest('/baseline', { ...wrongUid.scope, uid: '913' }, socket),
    )

    // Wrong uid fenced that relay; re-ensure fresh lane and perform real signed /admit!
    const fresh = await f.lane()
    const started = await admitAndProveLocalStopOnClose(f.key, handle.mountSource, fresh.operationId)
    assert.ok(f.events.includes(`provision:${fresh.operationId}`))
    assert.ok(f.events.includes(`start:${fresh.operationId}`))
    await remotePoolControlRequest(
      '/abandon',
      { ...started.scope, turnKey: started.turnKey },
      started.socket,
    )
    assert.deepEqual(await f.lane(), fresh)
  } finally {
    await f.cleanup()
  }
})

test('chats get their own lanes; concurrent first turns of one chat share a single placement', async () => {
  const f = await fixture()
  try {
    const handle = await f.container()
    const [a1, a2, other] = await Promise.all([
      f.lane(),
      f.lane(),
      f.lane('agent:main:webchat:dm:fixture_chat2'),
    ])
    assert.deepEqual(a1, a2)
    assert.notEqual(other.operationId, a1.operationId)
    assert.equal(f.places.length, 2)
    assert.deepEqual(
      readdirSync(handle.mountSource).sort(),
      ['authority-public.json', a1.operationId, other.operationId].sort(),
    )
  } finally {
    await f.cleanup()
  }
})

test('a full pool hands the longest-idle chat lane to a new chat; a chat mid-turn keeps its lane', async () => {
  const f = await fixture({ capacity: 2 })
  try {
    const handle = await f.container()
    const chat2 = 'agent:main:webchat:dm:fixture_chat2'
    const chat3 = 'agent:main:webchat:dm:fixture_chat3'
    const first = await f.lane()
    const second = await f.lane(chat2)
    const busySecond = await admitAndProveLocalStopOnClose(f.key, handle.mountSource, second.operationId)
    const third = await f.lane(chat3)
    assert.notEqual(third.operationId, first.operationId)
    assert.ok(f.states.some(([op, state]) => op === first.operationId && state === 'released'))
    assert.ok(!f.states.some(([op, state]) => op === second.operationId && state === 'released'))

    const back = await f.lane()
    assert.equal(back.operationId, first.operationId)
    assert.ok(f.states.some(([op, state]) => op === third.operationId && state === 'released'))

    const busyBack = await admitAndProveLocalStopOnClose(f.key, handle.mountSource, back.operationId)
    await assert.rejects(f.lane(chat3), /REMOTE_LANE_UNAVAILABLE/)

    await remotePoolControlRequest('/abandon', { ...busySecond.scope, turnKey: busySecond.turnKey }, busySecond.socket)
    await remotePoolControlRequest('/abandon', { ...busyBack.scope, turnKey: busyBack.turnKey }, busyBack.socket)
  } finally {
    await f.cleanup()
  }
})

test('a full pool reclaims a lane of the profile the chat needs, not just the longest-idle one', async () => {
  const onQ = 'agent:main:webchat:dm:fixture_chatq'
  const back = 'agent:main:webchat:dm:fixture_chatb'
  const f = await fixture({ capacity: 1, profileOf: (k) => (k === onQ ? 'profile-q' : 'profile-p') })
  try {
    await f.container()
    const q = await f.lane(onQ)
    const p = await f.lane()
    const placed = await f.lane(back)
    assert.ok(f.states.some(([op, state]) => op === p.operationId && state === 'released'))
    assert.ok(!f.states.some(([op, state]) => op === q.operationId && state === 'released'))
    assert.notEqual(placed.operationId, p.operationId)
  } finally {
    await f.cleanup()
  }
})

test('a deleted chat frees its idle lanes at once; a mid-turn lane and other chats keep theirs', async () => {
  const f = await fixture()
  try {
    const handle = await f.container()
    const released = (op: string) => f.states.some(([o, state]) => o === op && state === 'released')
    const main = await f.lane()
    const helper = await f.lane('agent:coding-assistant:webchat:dm:fixture_chat1')
    const similar = await f.lane('agent:main:webchat:dm:fixture_chat10')
    const busy = await f.lane('agent:main:webchat:dm:fixture_chat2')
    const busyAdm = await admitAndProveLocalStopOnClose(f.key, handle.mountSource, busy.operationId)

    await f.runtime.releaseChat(913, 'fixture_chat1')
    assert.ok(!released(main.operationId))
    await f.runtime.releaseChat(912, 'fixture_chat1')
    assert.ok(released(main.operationId) && released(helper.operationId))
    assert.ok(!existsSync(join(handle.mountSource, main.operationId)))
    assert.ok(!released(similar.operationId))
    await f.runtime.releaseChat(912, 'fixture_chat2')
    assert.ok(!released(busy.operationId))
    await remotePoolControlRequest('/abandon', { ...busyAdm.scope, turnKey: busyAdm.turnKey }, busyAdm.socket)
  } finally {
    await f.cleanup()
  }
})

test('a stopped lane or a model switch gets a new lane only after the old remote exit', async () => {
  const f = await fixture()
  try {
    const handle = await f.container()
    const first = await f.lane()
    const adm = await admitAndProveLocalStopOnClose(f.key, handle.mountSource, first.operationId)
    await remotePoolControlRequest('/abandon', { ...adm.scope, turnKey: adm.turnKey }, adm.socket)
    await remotePoolControlRequest('/stop', adm.scope, adm.socket)
    const again = await f.lane()
    assert.equal(again.operationId, first.operationId)
    await f.lane(SESSION, 'claude-sonnet-5-5-remote')
    assert.equal(
      JSON.parse(readFileSync(join(handle.mountSource, first.operationId, 'binding.json'), 'utf8'))
        .canonicalModel,
      'claude-sonnet-5-5-remote',
    )
    assert.equal(f.places.length, 3)
  } finally {
    await f.cleanup()
  }
})

test('release stops every lane, reports an unproved exit, and never blocks the next container', async () => {
  const f = await fixture({ failStop: true })
  try {
    const handle = await f.container()
    const a = await f.lane()
    const b = await f.lane('agent:main:webchat:dm:fixture_chat2')
    await f.runtime.release('91', DOCKER)
    assert.equal(existsSync(handle.mountSource), false)
    assert.deepEqual(
      new Set(f.states.filter(([, s]) => s !== 'running')),
      new Set([
        [a.operationId, 'unknown'],
        [b.operationId, 'unknown'],
      ]),
    )
    await assert.rejects(f.lane(), /REMOTE_LANE_UNAVAILABLE/)
    await f.container('91')
    assert.equal((await f.lane()).operationId, a.operationId)
  } finally {
    await f.cleanup()
  }
})

test('a node that cannot be prepared fails the turn without leaving a lane behind', async () => {
  const f = await fixture({ failPlace: true })
  try {
    const handle = await f.container()
    await assert.rejects(
      f.lane(),
      (error: Error) => error.message === 'REMOTE_LANE_UNAVAILABLE',
    )
    assert.deepEqual(readdirSync(handle.mountSource), ['authority-public.json'])
  } finally {
    await f.cleanup()
  }
})

test('a restarted master adopts live container views, drops lane leftovers and ignores unknown entries', async () => {
  const first = await fixture()
  try {
    const handle = await first.container()
    const lane = await first.lane()
    writeFileSync(join(handle.mountSource, 'binding.json'), '{}')
    mkdirSync(join(first.baseRoot, 'not-a-container'))
    mkdirSync(join(first.baseRoot, 'b'.repeat(24)), { mode: 0o700 })
    const restarted = await fixture({ baseRoot: first.baseRoot })
    const backend = await restarted.lane()
    assert.equal(backend.sessionKey, SESSION)
    assert.notEqual(backend.operationId, lane.operationId)
    await restarted.runtime.release('91')
  } finally {
    await first.cleanup()
  }
})

test('a chat moving to another container hands its node root over only after the old lane stopped', async () => {
  const f = await fixture()
  try {
    const a = await f.container('91')
    const b = await f.container('92')
    const first = await f.lane(SESSION, MODEL, '91')
    const adm = await admitAndProveLocalStopOnClose(f.key, a.mountSource, first.operationId)
    await remotePoolControlRequest('/abandon', { ...adm.scope, turnKey: adm.turnKey }, adm.socket)
    const moved = await f.lane(SESSION, MODEL, '92')
    const op = first.operationId
    assert.equal(moved.operationId, op)
    assert.ok(f.events.includes(`stop:${op}`))
    assert.deepEqual(readdirSync(a.mountSource), ['authority-public.json'])
    assert.deepEqual(readdirSync(b.mountSource).sort(), ['authority-public.json', op].sort())
    await f.runtime.release('92')
  } finally {
    await f.cleanup()
  }
})

test('concurrent first turns of one chat in two containers are placed one after the other', async () => {
  const f = await fixture()
  try {
    const a = await f.container('91')
    const b = await f.container('92')
    const [x, y] = await Promise.all([
      f.lane(SESSION, MODEL, '91'),
      f.lane(SESSION, MODEL, '92'),
    ])
    assert.equal(x.operationId, y.operationId)
    const placedContainers = f.places.map((p) => String(p.containerDbId))
    assert.deepEqual([...placedContainers].sort(), ['91', '92'])
    const winner = placedContainers.at(-1)!
    const views = [...readdirSync(a.mountSource), ...readdirSync(b.mountSource)].filter(
      (n) => n !== 'authority-public.json',
    )
    assert.deepEqual(views, [x.operationId])
    await f.runtime.release(winner)
  } finally {
    await f.cleanup()
  }
})

test('a container released while its lane is being prepared never ends up serving it', async () => {
  let open!: () => void
  const f = await fixture({
    holdPlace: new Promise<void>((resolve) => {
      open = resolve
    }),
  })
  try {
    const handle = await f.container()
    const pending = f.lane()
    await f.waitForPlacement(pending)
    const released = f.runtime.release('91')
    open()
    await assert.rejects(pending, /REMOTE_LANE_UNAVAILABLE/)
    await released
    assert.equal(existsSync(handle.mountSource), false)
    assert.deepEqual(f.states.filter(([, s]) => s === 'running'), [])
  } finally {
    open()
    await f.cleanup()
  }
})

test('two different models queued for one chat each get their own lane in order', async () => {
  let open!: () => void
  const f = await fixture({
    holdPlace: new Promise<void>((resolve) => {
      open = resolve
    }),
  })
  try {
    const handle = await f.container()
    const first = f.lane(SESSION, MODEL)
    await f.waitForPlacement(first)
    const second = f.lane(SESSION, 'claude-haiku-5-5-remote')
    await new Promise<void>((resolve) => setImmediate(resolve))
    assert.deepEqual(f.places.map((p) => p.canonicalModel), [MODEL], 'second model must wait')
    open()
    const [opus, haiku] = await Promise.all([first, second])
    assert.equal(opus.operationId, haiku.operationId)
    assert.deepEqual(
      f.places.map((p) => p.canonicalModel),
      [MODEL, 'claude-haiku-5-5-remote'],
    )
    assert.ok(f.events.includes(`stop:${opus.operationId}`))
    const b = JSON.parse(
      readFileSync(join(handle.mountSource, haiku.operationId, 'binding.json'), 'utf8'),
    )
    assert.equal(b.canonicalModel, 'claude-haiku-5-5-remote')
  } finally {
    open()
    await f.cleanup()
  }
})

test('a request queued for a container that was released meanwhile leaves the other container lane alone', async () => {
  let open!: () => void
  const f = await fixture({
    holdPlace: new Promise<void>((resolve) => {
      open = resolve
    }),
  })
  try {
    await f.container('91')
    const b = await f.container('92')
    const fresh = f.lane(SESSION, MODEL, '92')
    await f.waitForPlacement(fresh)
    const stale = f.lane(SESSION, MODEL, '91')
    const released = f.runtime.release('91')
    open()
    const backend = await fresh
    await assert.rejects(stale, /REMOTE_LANE_UNAVAILABLE/)
    await released
    assert.deepEqual(f.places.map((p) => p.containerDbId), ['92'])
    assert.deepEqual(
      readdirSync(b.mountSource).sort(),
      ['authority-public.json', backend.operationId].sort(),
    )
    assert.ok(existsSync(join(b.mountSource, backend.operationId, 'relay.sock')))
    await f.runtime.release('92')
  } finally {
    open()
    await f.cleanup()
  }
})

test('Codex creation failures release unexposed placement; failed running write never publishes a live owner', async () => {
  const ccInfo = await getSharedCcInfo()
  for (const failure of ['finance', 'running'] as const) {
    const dir = mkdtempSync('/tmp/cr-')
    const states: string[] = []
    const operationId = randomUUID()
    const runId = randomUUID()
    const key = generateKeyPairSync('ed25519')
    let attempts = 0
    const factory = root ? createRemoteLaneRuntime : __createNonRootRemoteLaneRuntimeForTests
    const runtime = factory({
      selfhost: true,
      env,
      financeFactory: (b, l) => {
        if (failure === 'finance') throw new Error('finance unavailable')
        return financeFactory(b, l)
      },
      configuration: () => ({
        baseRoot: join(dir, 'runtime'),
        controllerPath: '/unused/controller',
        v4HostFactory: () => ({
          preflight: async () => ({ memoryOk: true, activeSessions: 0 }),
          provision: async () => {},
          open: () => {
            throw new Error('must not open')
          },
          stop: async () => ({ remoteStopped: true as const }),
        }),
      }),
      hooks: {
        async place(req) {
          attempts += 1
          return makeV4Placement({
            operationId,
            runId,
            generation: String(attempts),
            dockerId: req.dockerId,
            containerDbId: req.containerDbId,
            sessionKey: req.sessionKey,
            canonicalModel: req.canonicalModel,
            profileId: 'profile-1',
            driverDigest: ccInfo.driverDigest,
            coreDigest: ccInfo.coreDigest,
            driverVersion: ccInfo.driverVersion,
          })
        },
        async onNativeThread() {},
        async onRemoteStart() {
          throw new Error('must not start')
        },
        async onState(_op, state) {
          states.push(state)
          if (failure === 'running' && state === 'running') {
            throw new Error('write unavailable')
          }
        },
      },
    })!
    try {
      const handle = (await runtime.prepare({
        uid: 912,
        containerDbId: '91',
        local: true,
        publicKeyring: `fixture-key:${(key.publicKey.export({ format: 'jwk' }) as { x: string }).x}`,
      }))!
      await runtime.bindCreated(handle, DOCKER)
      await runtime.activate(handle, DOCKER)
      const ensure = () =>
        runtime.ensureLane({
          uid: 912,
          containerDbId: '91',
          sessionKey: SESSION,
          canonicalModel: 'gpt-6-luna-remote',
          engine: 'codex',
        })
      await assert.rejects(ensure(), /REMOTE_LANE_UNAVAILABLE/)
      assert.equal(states.at(-1), 'released', failure)
      if (failure === 'running') {
        assert.ok(states.includes('running'), 'must reach the intended state-write fault')
      }
      assert.deepEqual(readdirSync(handle.mountSource), ['authority-public.json'])
      await assert.rejects(ensure(), /REMOTE_LANE_UNAVAILABLE/)
      assert.equal(attempts, 2, 'failed running callback must not leave a reusable owner')
    } finally {
      await runtime.release('91').catch(() => {})
      rmSync(dir, { recursive: true, force: true })
    }
  }
})

test('R1 prepare failure closes persistent placement; unproved stop occupies until proof then same chat retries', async () => {
  const ccInfo = await getSharedCcInfo()
  for (const unknown of [false, true]) {
    const dir = mkdtempSync('/tmp/cl-r1-')
    let failRunning = true
    let failStop = unknown
    const persisted = new Map<string, string>()
    const states: Array<[string, string]> = []
    const places: Array<Record<string, unknown>> = []
    const opId = randomUUID()
    let gen = 0
    const factory = root ? createRemoteLaneRuntime : __createNonRootRemoteLaneRuntimeForTests
    const runtime = factory({
      selfhost: true,
      env,
      financeFactory,
      configuration: () => ({
        baseRoot: join(dir, 'r'),
        controllerPath: '/unused/controller',
        v4HostFactory: () => ({
          preflight: async () => ({ memoryOk: true, activeSessions: 0 }),
          provision: async () => {},
          open: () => {
            throw new Error('unused')
          },
          stop: async () => {
            if (failStop) throw new Error('stop unproven')
            return { remoteStopped: true as const }
          },
        }),
      }),
      hooks: {
        async place(req) {
          if (
            persisted.get(req.sessionKey) !== undefined &&
            persisted.get(req.sessionKey) !== 'released'
          ) {
            throw new Error('REMOTE_LANE_STOP_UNPROVEN')
          }
          places.push({ ...req })
          persisted.set(req.sessionKey, 'preparing')
          gen += 1
          return makeV4Placement({
            operationId: opId,
            runId: randomUUID(),
            generation: String(gen),
            dockerId: req.dockerId,
            containerDbId: req.containerDbId,
            sessionKey: req.sessionKey,
            canonicalModel: req.canonicalModel,
            profileId: 'profile-1',
            driverDigest: ccInfo.driverDigest,
            coreDigest: ccInfo.coreDigest,
            driverVersion: ccInfo.driverVersion,
          })
        },
        async onNativeThread() {},
        async onRemoteStart() {},
        async onState(id, state) {
          states.push([id, state])
          persisted.set(SESSION, state)
          if (failRunning && state === 'running') {
            throw new Error('simulated prepare/publish failure')
          }
        },
      },
    })!
    try {
      const key = generateKeyPairSync('ed25519')
      const handle = (await runtime.prepare({
        uid: 912,
        containerDbId: '91',
        local: true,
        publicKeyring: `fixture-key:${(key.publicKey.export({ format: 'jwk' }) as { x: string }).x}`,
      }))!
      await runtime.bindCreated(handle, DOCKER)
      await runtime.activate(handle, DOCKER)
      const callLane = () =>
        runtime.ensureLane({ uid: 912, containerDbId: '91', sessionKey: SESSION, canonicalModel: MODEL })
      await assert.rejects(callLane(), /REMOTE_LANE_UNAVAILABLE/)
      assert.equal(states.at(-1)?.[1], unknown ? 'unknown' : 'released')
      if (unknown) {
        failRunning = false
        await assert.rejects(callLane(), /REMOTE_LANE_UNAVAILABLE/)
        assert.equal(places.length, 1, 'no second placement before stop proof')
      }
      failStop = false
      failRunning = false
      const recovered = await callLane()
      assert.ok(recovered.operationId)
      assert.equal(states.at(-1)?.[1], 'running')
      assert.equal(places.length, 2)
    } finally {
      await runtime.release('91').catch(() => {})
      rmSync(dir, { recursive: true, force: true })
    }
  }
})

test('a lane stopped by the container over relay.sock unregisters drain and releases binding without waiting for another turn (OCV5-777)', async () => {
  const f = await fixture({ enforcePlacementState: true })
  try {
    const handle = await f.container()
    const first = await f.lane()
    const drainKey = `${first.operationId}:1`
    assert.equal(f.drainRelays.has(drainKey), true)
    assert.equal(f.drainRelays.get(drainKey)?.idle, true)

    const adm = await admitAndProveLocalStopOnClose(f.key, handle.mountSource, first.operationId)
    assert.equal(f.drainRelays.get(drainKey)?.idle, false, 'busy mid-turn before /stop')

    await remotePoolControlRequest('/abandon', { ...adm.scope, turnKey: adm.turnKey }, adm.socket)
    const [stopReply1, stopReply2] = await Promise.all([
      remotePoolControlRequest('/stop', adm.scope, adm.socket),
      remotePoolControlRequest('/stop', adm.scope, adm.socket),
    ])
    assert.equal(stopReply1.remoteStopped, true)
    assert.equal(stopReply2.remoteStopped, true)

    const viewDir = join(handle.mountSource, first.operationId)
    const deadline = Date.now() + 2_000
    while ((f.drainRelays.size > 0 || existsSync(viewDir)) && Date.now() < deadline) {
      await new Promise((resolve) => setTimeout(resolve, 10))
    }
    assert.equal(f.drainRelays.size, 0, 'stopped relay must unregister from drain coordinator immediately')
    assert.equal(f.states.at(-1)?.[1], 'released', 'persistent binding must transition to released without waiting for Turn 2')
    assert.equal(existsSync(viewDir), false)
  } finally {
    await f.cleanup()
  }
})

test('v4 RemotePoolRelay settled turn clears lease timer so drainForCutover passes past TTL and idle fence auto-releases (OCV5-780)', async () => {
  const { RemoteReleaseDrainCoordinator } = await import('../account-pool/remotePool/drainGate.js')

  const sandbox = mkdtempSync('/tmp/oc-drvtest-rt780-')
  const rtDir = mkdtempSync('/tmp/cl-')
  const baseRoot = join(rtDir, 'r')
  const resRoot = join(sandbox, 'resources')
  const fakeSys = join(sandbox, 'fake-systemd')
  const exitSignalFile = join(sandbox, 'idle-exit')
  const sbxEnv = {
    OC_REMOTE_RESOURCE_ROOT: resRoot,
    OC_REMOTE_TEST_FAKE_SYSTEMD_DIR: fakeSys,
    OC_REMOTE_NODE_MEMORY_BUDGET: String(4096 * 1024 * 1024),
    OC_REMOTE_TEST_MEM_AVAILABLE_BYTES: String(4096 * 1024 * 1024),
  }
  const prevEnv = {
    OC_REMOTE_RESOURCE_ROOT: process.env.OC_REMOTE_RESOURCE_ROOT,
    OC_REMOTE_TEST_FAKE_SYSTEMD_DIR: process.env.OC_REMOTE_TEST_FAKE_SYSTEMD_DIR,
    OC_REMOTE_NODE_MEMORY_BUDGET: process.env.OC_REMOTE_NODE_MEMORY_BUDGET,
    OC_REMOTE_TEST_MEM_AVAILABLE_BYTES: process.env.OC_REMOTE_TEST_MEM_AVAILABLE_BYTES,
  }
  Object.assign(process.env, sbxEnv)

  const cliPath = join(sandbox, 'fake-claude-rt780')
  writeFileSync(
    cliPath,
    `#!/usr/bin/env python3
import json, os, pathlib, re, sys, time
args = sys.argv[1:]
if "-p" in args:
    for raw in sys.stdin:
        msg = json.loads(raw)
        if msg.get("type") == "control_request" and msg.get("request", {}).get("subtype") == "initialize":
            out = {"type": "control_response", "response": {"subtype": "success", "request_id": msg["request_id"], "response": {
                "claude_code_version": "2.1.316", "account": {"email": "a@b.c", "subscriptionType": "max"},
                "models": [{"value": "claude-opus-4-6", "displayName": "Opus 4.6", "supportedEffortLevels": ["low", "medium", "high"], "supportsAdaptiveThinking": True}]
            }}}
            sys.stdout.write(json.dumps(out) + "\\n"); sys.stdout.flush(); sys.exit(0)
    sys.exit(1)
def arg_val(flag, default=""):
    return args[args.index(flag) + 1] if flag in args else default
model = arg_val("--model", "claude-opus-4-6")
session_id = arg_val("--session-id") or arg_val("--resume")
home_dir = pathlib.Path(os.environ.get("HOME", "/tmp"))
sanitized_cwd = re.sub(r"[^A-Za-z0-9]", "-", os.getcwd())
tp = home_dir / ".claude/projects" / sanitized_cwd / f"{session_id}.jsonl"
if "--session-id" in args:
    tp.parent.mkdir(parents=True, exist_ok=True)
    tp.write_text(json.dumps({"sessionId": session_id}) + "\\n")
sys.stdout.write(json.dumps({"type": "system", "subtype": "init", "session_id": session_id, "model": model, "tools": ["mcp__ocbridge__NoopTool"]}) + "\\n")
sys.stdout.flush()
for raw in sys.stdin:
    if not raw.strip():
        continue
    msg = json.loads(raw)
    if msg.get("type") != "user":
        continue
    sys.stdout.write(json.dumps({"type": "stream_event", "session_id": session_id, "event": {"type": "content_block_delta", "delta": {"type": "text_delta", "text": "ok"}}}) + "\\n")
    sys.stdout.write(json.dumps({"type": "result", "subtype": "success", "is_error": False, "session_id": session_id, "uuid": "res-780-1",
        "usage": {"input_tokens": 5, "output_tokens": 2, "cache_read_input_tokens": 0, "cache_creation_input_tokens": 0}}) + "\\n")
    sys.stdout.flush()
    exit_marker = pathlib.Path(${JSON.stringify(exitSignalFile)})
    while not exit_marker.exists():
        time.sleep(0.02)
    sys.exit(1)
`,
    { mode: 0o755 },
  )
  chmodSync(cliPath, 0o755)

  const controllerPath = fileURLToPath(
    new URL('../../../../scripts/agent-remote/core/controller.py', import.meta.url),
  )
  const controllerSha256 = createHash('sha256').update(readFileSync(controllerPath)).digest('hex')
  const workerInfo = await getSharedCcInfo()
  let runtime: ReturnType<typeof createRemoteLaneRuntime> | undefined

  try {
    const key = generateKeyPairSync('ed25519')
    const keyId = 'fixture-v4-key'
    const pubBytes = new Uint8Array(
      Buffer.from((key.publicKey.export({ format: 'jwk' }) as { x: string }).x, 'base64url'),
    )
    const keyring = new Map([[keyId, pubBytes]])
    const publicKeyring = `${keyId}:${(key.publicKey.export({ format: 'jwk' }) as { x: string }).x}`

    const drainGate = new RemoteReleaseDrainCoordinator()
    const zeroJournalPool = { query: async () => ({ rows: [{ cnt: '0' }] }) } as any
    const states: Array<[string, string]> = []
    const operationId = randomUUID()
    const runId = randomUUID()
    const laneRoot = join(sandbox, `run-lane-${operationId}`)
    const probeRoot = join(sandbox, `run-probe-${operationId}`)
    const upstreamModel = 'claude-opus-4-6'

    const bootstrapSpec = {
      controllerPath,
      controllerSha256,
      manifest: {
        version: 4 as const,
        root: laneRoot,
        driverId: 'cc',
        engineId: 'cc',
        operationId,
        runId,
        generation: '1',
        profileId: 'ebc80fa6-0348-49a3-b1c1-8a08017114d6',
        authEpoch: 'epoch-1',
        model: upstreamModel,
        driverDigest: workerInfo.driverDigest,
        coreDigest: workerInfo.coreDigest,
      },
      driverContext: {
        cliPath,
        accountHome: sandbox,
        bridgeMode: 'stdio-fixture',
        initialSessionUuid: randomUUID(),
      },
      verifiedProbe: {
        schemaVersion: 4 as const,
        engineId: 'cc',
        driverId: 'cc',
        driverVersion: workerInfo.driverVersion,
        source: 'bootstrap:init',
        freshness: 'cli-observed' as const,
        authPresent: true,
        accountObserved: true,
        cliVersion: '2.1.316',
        cliSha256: 'a'.repeat(64),
        models: [
          {
            upstreamModelId: upstreamModel,
            displayName: 'Opus 4.6',
            supportedEfforts: ['low', 'medium', 'high'],
            defaultEffort: 'medium',
            supportsAdaptiveThinking: true,
            supportsVision: true,
          },
        ],
        rawResponseSha256: 'b'.repeat(64),
        observedAt: '2026-11-17T00:00:00Z',
      },
    }
    const probed = await RemotePoolSshHost.forLocalSandbox(bootstrapSpec, sbxEnv).probe(
      { cliPath, accountHome: sandbox },
      probeRoot,
    )
    const spec = { ...bootstrapSpec, verifiedProbe: probed.snapshot }
    const v4Binding = {
      version: REMOTE_DRIVER_PROTOCOL_VERSION,
      backendKind: REMOTE_DRIVER_BACKEND,
      operationId,
      runId,
      uid: '912',
      containerDbId: '91',
      dockerId: DOCKER,
      sessionKey: SESSION,
      canonicalModel: MODEL,
      upstreamModel,
      driverId: 'cc',
      engineId: 'cc',
      authorityEngine: 'ccb' as const,
      driverVersion: workerInfo.driverVersion,
      driverDigest: workerInfo.driverDigest,
      coreDigest: workerInfo.coreDigest,
      probeFingerprint: probed.probeFingerprint,
      manifestSha256: remoteCanonicalSha256(spec.manifest),
      generation: '1',
      profileId: 'ebc80fa6-0348-49a3-b1c1-8a08017114d6',
      authEpoch: 'epoch-1',
      capability: 'c'.repeat(64),
      expiresAt: Date.now() + 600_000,
    }

    const v4FinanceFactory: RemoteFinanceFactory = () => ({
      async admit() {
        throw new Error('legacy admit unused')
      },
      async admitV4(inp) {
        const a = verifyAuthority(inp.authorityEnvelope, keyring, Date.now())
        const requestId = a.billingRequestId ?? `req-${a.authorityTurnId}`
        return {
          requestId,
          beforeHostStart: async () => {},
          beforeDispatch: async () => {},
          bindNativeThread: async () => null,
          abandonUndispatched: async () => ({
            state: 'proven',
            requestId,
            disposition: 'waived_zero',
          }),
          terminal: async (rcpt) => ({
            state: 'proven',
            requestId: rcpt.requestId,
            disposition: 'settled',
          }),
          stop: async () => {},
        }
      },
    })

    const factory = root ? createRemoteLaneRuntime : __createNonRootRemoteLaneRuntimeForTests
    runtime = factory({
      selfhost: true,
      env: { ...env, ...sbxEnv },
      financeFactory: v4FinanceFactory,
      configuration: () => ({
        baseRoot,
        controllerPath,
        v4HostFactory: (p) => RemotePoolSshHost.forLocalSandbox(p.spec, sbxEnv),
      }),
      hooks: {
        async place() {
          return {
            operationId,
            runId,
            generation: '1',
            profileId: v4Binding.profileId,
            taskRoot: laneRoot,
            provisionPacket: Buffer.alloc(0),
            target: {
              host: '127.0.0.1',
              port: 22,
              user: 'box',
              keyPath: '/unused',
              knownHostsPath: '/unused',
              controllerSha256,
              upstreamModel,
              taskRootPrefix: '/tmp/oc-drvtest-',
            },
            v4: {
              binding: v4Binding,
              spec,
              sshTarget: {
                host: '127.0.0.1',
                port: 22,
                user: 'box',
                keyPath: '/unused',
                knownHostsPath: '/unused',
                driverId: 'cc',
                engineId: 'cc',
                controllerSha256,
                upstreamModel,
                taskRootPrefix: '/tmp/oc-drvtest-',
              },
            },
          }
        },
        async onNativeThread() {},
        async onRemoteStart() {},
        async onState(op, st) {
          states.push([op, st])
        },
        registerDrainRelay: (id, handle) => drainGate.registerRelay(id, handle),
      },
    })!

    const handle = (await runtime.prepare({
      uid: 912,
      containerDbId: '91',
      local: true,
      publicKeyring,
    }))!
    await runtime.bindCreated(handle, DOCKER)
    await runtime.activate(handle, DOCKER)
    await runtime.ensureLane({
      uid: 912,
      containerDbId: '91',
      sessionKey: SESSION,
      canonicalModel: MODEL,
    })
    assert.equal(drainGate.registeredRelayCount, 1)
    assert.equal(drainGate.activeRelayCount, 0)

    const socket = join(handle.mountSource, operationId, 'relay.sock')
    const scope = {
      capability: v4Binding.capability,
      operationId: v4Binding.operationId,
      sessionKey: v4Binding.sessionKey,
      uid: v4Binding.uid,
      containerDbId: v4Binding.containerDbId,
      dockerId: v4Binding.dockerId,
      generation: v4Binding.generation,
      driverId: v4Binding.driverId,
      engineId: v4Binding.engineId,
    }
    const now = Date.now()
    const authorityTurnId = createHash('md5').update('rt780-t1').digest('hex')
    const turnKey = createHash('sha256').update('rt780-tk1').digest('hex')
    const authPayload: ModelAuthorityPayload = {
      v: MODEL_AUTHORITY_VERSION,
      keyId,
      uid: 912,
      containerId: 91,
      authorityTurnId,
      connectionChallenge: 'rt780',
      canonicalModel: MODEL,
      engine: 'ccb',
      executionBackend: remotePoolBackendOf(v4Binding),
      securityEpoch: 1,
      executionRevision: 'r1',
      issuedAt: now,
      expiresAt: now + 60_000,
      executionDescriptor: {
        capabilityProfile: {
          ccb: { capabilityZero: true, supportsThinking: true, contextOwner: 'box-native-v1' },
        },
        capabilitySchemaVersion: 1,
        contextWindow: 200_000,
        supportsVision: true,
        supportedEfforts: ['low', 'medium', 'high'],
      },
    }
    const coldStartLeasePayload: TurnLease = {
      v: MODEL_AUTHORITY_VERSION,
      keyId,
      uid: 912,
      containerId: 91,
      authorityTurnId,
      connectionChallenge: 'rt780',
      canonicalModel: MODEL,
      securityEpoch: 1,
      issuedAt: now,
      expiresAt: now + 30_000,
    }
    const admitRes = await remotePoolControlRequest(
      '/admit',
      {
        ...scope,
        authority: encodeAuthorityEnvelope(
          authPayload,
          sign(null, authoritySigningInput(authPayload), key.privateKey),
        ),
        lease: encodeTurnLeaseEnvelope(
          coldStartLeasePayload,
          sign(null, turnLeaseSigningInput(coldStartLeasePayload), key.privateKey),
        ),
        turnKey,
        catalog: { tools: [{ name: 'NoopTool', description: 'noop', inputSchema: { type: 'object' } }] },
      },
      socket,
    )
    let afterSeq = Number(admitRes.seq)
    const nativeSessionId = String(admitRes.nativeSessionId)
    assert.equal(drainGate.activeRelayCount, 1, 'busy while turn is active')

    const renewIssuedAt = Date.now()
    const leaseExpiresAt = renewIssuedAt + 900
    const shortLeasePayload: TurnLease = {
      ...coldStartLeasePayload,
      issuedAt: renewIssuedAt,
      expiresAt: leaseExpiresAt,
    }
    await remotePoolControlRequest(
      '/renew',
      {
        ...scope,
        lease: encodeTurnLeaseEnvelope(
          shortLeasePayload,
          sign(null, turnLeaseSigningInput(shortLeasePayload), key.privateKey),
        ),
      },
      socket,
    )

    await remotePoolControlRequest(
      '/command',
      {
        ...scope,
        command: {
          kind: 'newTurn',
          commandId: 'cmd-rt780-1',
          model: upstreamModel,
          prompt: 'ping',
          nativeSessionId,
        },
      },
      socket,
    )

    let settled = false
    const settleDeadline = Date.now() + 1_800
    while (!settled && Date.now() < settleDeadline) {
      const polled = await remotePoolControlRequest('/poll', { ...scope, afterSeq }, socket)
      const frames = (polled.frames as Array<{ seq: number; frame: { kind: string } }>) ?? []
      for (const f of frames) {
        afterSeq = f.seq
        if (f.frame.kind === 'turn_settled') settled = true
      }
      if (!settled) await new Promise((r) => setTimeout(r, 20))
    }
    assert.equal(settled, true, 'turn must settle before short lease TTL expires')
    assert.equal(drainGate.activeRelayCount, 0)

    const waitMs = Math.max(250, leaseExpiresAt - Date.now() + 300)
    await new Promise((r) => setTimeout(r, waitMs))
    assert.equal(drainGate.activeRelayCount, 0, 'settled v4 lane must remain idle past turn lease TTL')
    const drain1 = await drainGate.drainForCutover(zeroJournalPool, {
      timeoutMs: 200,
      keepClosedForRestart: false,
    })
    assert.equal(drain1.drained, true)

    writeFileSync(exitSignalFile, '1\n')
    const releaseDeadline = Date.now() + 3_000
    while (drainGate.registeredRelayCount > 0 && Date.now() < releaseDeadline) {
      await new Promise((r) => setTimeout(r, 25))
    }
    assert.equal(
      drainGate.registeredRelayCount,
      0,
      'idle-fenced v4 lane must auto-stop and unregister drain handle',
    )
    assert.equal(
      states.at(-1)?.[1],
      'released',
      'idle-fenced v4 lane must transition persistent binding to released',
    )
    const drain2 = await drainGate.drainForCutover(zeroJournalPool, {
      timeoutMs: 200,
      keepClosedForRestart: false,
    })
    assert.equal(drain2.drained, true)
  } finally {
    await runtime?.release('91').catch(() => {})
    for (const [k, v] of Object.entries(prevEnv)) {
      if (v === undefined) Reflect.deleteProperty(process.env, k)
      else process.env[k] = v
    }
    rmSync(rtDir, { recursive: true, force: true })
    rmSync(sandbox, { recursive: true, force: true })
  }
})
