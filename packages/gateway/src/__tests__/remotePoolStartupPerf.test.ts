/**
 * Unit & contract tests for OCV5-989 P0-1 & P0-2 remote-driver-v4 cold-start optimizations:
 * 1. `buildPinnedSshArgs` backwards compatibility + optional ControlPath mux socket reuse.
 * 2. `RemotePoolSshMuxPool`: concurrent acquire coalescing, `maxChannelsPerMaster` slot spill,
 *    instant `tryAcquireReady`, graceful fallback on master startup failure, and clean `close()`.
 * 3. `RemotePoolSshHost` mux lease acquire/release across `control()` and `open()`.
 * 4. `RemotePoolRelay`:
 *    - `/admit` optional `effort` validation & forwarding into `initialize` and `resume` commands,
 *    - skipping duplicate `host.preflight()` when `initialPreflightPassedAt` is fresh (< 60s),
 *      while preserving `host.preflight()` when absent or stale,
 *    - genuinely parallel `openSocket()` + `openApp()` startup and fast cancellation when one fails.
 */
import assert from 'node:assert/strict'
import type { ChildProcessWithoutNullStreams } from 'node:child_process'
import { createHash, generateKeyPairSync, randomUUID, sign } from 'node:crypto'
import { EventEmitter } from 'node:events'
import { chmodSync, lstatSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { PassThrough } from 'node:stream'
import { describe, test, type TestContext } from 'node:test'
import { fileURLToPath } from 'node:url'
import {
  REMOTE_DRIVER_BACKEND,
  REMOTE_DRIVER_PROTOCOL_VERSION,
  authoritySigningInput,
  encodeAuthorityEnvelope,
  encodeTurnLeaseEnvelope,
  turnLeaseSigningInput,
  type AuthorityKeyring,
  type ModelAuthorityPayload,
  type RemoteDriverCommand,
  type RemoteProbeSnapshot,
  type TurnLease,
} from '@openclaude/protocol'
import {
  RemotePoolProbeHost,
  type RemotePoolProbeSpec,
  RemotePoolRelay,
  RemotePoolSshHost,
  RemotePoolSshMuxPool,
  buildPinnedSshArgs,
  buildPinnedSshMasterArgs,
  remotePoolBackendOf,
  type DriverWorkerClient,
  type RemotePoolBinding,
  type RemotePoolFinancePort,
  type RemotePoolHostPort,
  type RemotePoolLaneSpec,
} from '../remotePool/index.js'

function createFakeChild(): {
  child: ChildProcessWithoutNullStreams
  emitStdout: (line: string) => void
  finish: (code?: number | null) => void
  killedSignals: Array<NodeJS.Signals | number | undefined>
} {
  const ee = new EventEmitter()
  const stdin = new PassThrough()
  const stdout = new PassThrough()
  const stderr = new PassThrough()
  const killedSignals: Array<NodeJS.Signals | number | undefined> = []
  const fake = Object.assign(ee, {
    stdin,
    stdout,
    stderr,
    pid: 42424,
    killed: false,
    exitCode: null as number | null,
    kill(signal?: NodeJS.Signals | number) {
      killedSignals.push(signal)
      fake.killed = true
      if (fake.exitCode === null) {
        fake.exitCode = 143
        queueMicrotask(() => {
          stdout.end()
          stderr.end()
          ee.emit('exit', 143, signal ?? 'SIGTERM')
          ee.emit('close', 143, signal ?? 'SIGTERM')
        })
      }
      return true
    },
  })
  return {
    child: fake as unknown as ChildProcessWithoutNullStreams,
    emitStdout: (line: string) => {
      stdout.write(line.endsWith('\n') ? line : `${line}\n`)
    },
    finish: (code: number | null = 0) => {
      if (fake.exitCode !== null) return
      fake.exitCode = code
      stdout.end()
      stderr.end()
      ee.emit('exit', code, null)
      ee.emit('close', code, null)
    },
    killedSignals,
  }
}

function makeSignedAdmitFixtures(t: TestContext) {
  const dir = mkdtempSync(join(tmpdir(), 'oc-rp-perf-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const { publicKey, privateKey } = generateKeyPairSync('ed25519')
  const keyId = 'kid-perf-test'
  const keys: AuthorityKeyring = new Map([
    [keyId, new Uint8Array(Buffer.from(publicKey.export({ format: 'jwk' }).x!, 'base64url'))],
  ])
  const operationId = randomUUID()
  const runId = randomUUID()
  const hex64 = 'a'.repeat(64)
  const binding: RemotePoolBinding = {
    version: 4,
    backendKind: REMOTE_DRIVER_BACKEND,
    operationId,
    runId,
    uid: '3',
    containerDbId: '7438',
    dockerId: 'b'.repeat(64),
    sessionKey: 'agent:main:webchat:dm:perftest',
    canonicalModel: 'antigravity-gemini-4-neon-remote',
    upstreamModel: 'gemini-4-neon-high',
    driverId: 'antigravity',
    engineId: 'antigravity',
    authorityEngine: 'antigravity',
    driverVersion: '1.0.0',
    driverDigest: hex64,
    coreDigest: hex64,
    probeFingerprint: hex64,
    manifestSha256: hex64,
    generation: '1',
    profileId: 'default',
    authEpoch: hex64,
    capability: 'c'.repeat(64),
    expiresAt: Date.now() + 600_000,
  }
  const spec: RemotePoolLaneSpec = {
    controllerPath: `/opt/openclaude/remote-driver/${hex64}/core/controller.py`,
    controllerSha256: hex64,
    manifest: {
      version: 4,
      root: `/home/box/oc-remotedrv-antigravity-${operationId.replaceAll('-', '').slice(0, 24)}-g1`,
      driverId: 'antigravity',
      engineId: 'antigravity',
      operationId,
      runId,
      generation: '1',
      profileId: 'default',
      authEpoch: hex64,
      model: 'gemini-4-neon-high',
      driverDigest: hex64,
      coreDigest: hex64,
    },
    driverContext: {},
    verifiedProbe: {
      schemaVersion: 4,
      engineId: 'antigravity',
      driverId: 'antigravity',
      driverVersion: '1.0.0',
      source: 'test:fixture',
      freshness: 'cli-observed',
      authPresent: true,
      accountObserved: true,
      cliVersion: '1.5.18',
      cliSha256: hex64,
      models: [
        {
          upstreamModelId: 'gemini-4-neon-high',
          displayName: 'Gemini 4 Neon',
          supportedEfforts: ['low', 'medium', 'high', 'xhigh'],
          defaultEffort: 'high',
          supportsAdaptiveThinking: true,
          supportsVision: true,
        },
      ],
      rawResponseSha256: hex64,
      observedAt: new Date().toISOString(),
    },
  }
  const authorityTurnId = createHash('md5').update(`perf:${operationId}`).digest('hex')
  const now = Date.now()
  const payload: ModelAuthorityPayload = {
    v: 1,
    keyId,
    uid: 3,
    containerId: 7438,
    authorityTurnId,
    connectionChallenge: 'challenge-perf-1',
    canonicalModel: binding.canonicalModel,
    engine: 'antigravity',
    executionBackend: remotePoolBackendOf(binding),
    securityEpoch: 1,
    executionRevision: 'rev-1',
    issuedAt: now - 1_000,
    expiresAt: now + 600_000,
    executionDescriptor: {
      capabilityProfile: {},
      capabilitySchemaVersion: 1,
      contextWindow: 200_000,
      supportsVision: true,
      supportedEfforts: ['low', 'medium', 'high', 'xhigh'],
    },
  }
  const authority = encodeAuthorityEnvelope(
    payload,
    sign(null, authoritySigningInput(payload), privateKey),
  )
  const leaseObj: TurnLease = {
    v: 1,
    keyId,
    uid: 3,
    containerId: 7438,
    authorityTurnId,
    connectionChallenge: 'challenge-perf-1',
    canonicalModel: binding.canonicalModel,
    securityEpoch: 1,
    issuedAt: now - 1_000,
    expiresAt: now + 600_000,
  }
  const lease = encodeTurnLeaseEnvelope(
    leaseObj,
    sign(null, turnLeaseSigningInput(leaseObj), privateKey),
  )
  const turnKey = createHash('sha256').update(authorityTurnId).digest('hex')
  const finance: RemotePoolFinancePort = {
    async admit() {
      return {
        requestId: `req-${authorityTurnId}`,
        async beforeHostStart() {},
        async beforeDispatch() {},
        async bindNativeThread() {
          return null
        },
        async abandonUndispatched() {
          return { state: 'proven', receiptSha256: hex64 } as never
        },
        async terminal() {
          return { state: 'proven', receiptSha256: hex64 } as never
        },
        async stop() {},
      }
    },
  }
  const encodedCommands: RemoteDriverCommand[] = []
  const worker = {
    async info() {
      return {
        driverId: 'antigravity',
        engineId: 'antigravity',
        authorityEngine: 'antigravity',
        driverVersion: '1.0.0',
        driverDigest: hex64,
        coreDigest: hex64,
        usagePolicy: {
          semanticsId: 'antigravity-stream-json-v1',
          mode: 'per_turn',
          inputField: 'input_tokens',
          outputField: 'output_tokens',
          inputIncludesCacheRead: false,
          outputIncludesReasoning: true,
          allowCacheWrite: false,
        },
        meta: {},
      }
    },
    async encode(_driverId: string, command: RemoteDriverCommand, state: Record<string, unknown>) {
      encodedCommands.push(command)
      if (command.kind === 'initialize') {
        return {
          lines: [],
          nextNativeState: { ...state, initialized: true },
          immediateControlReplies: [
            {
              commandId: command.commandId,
              commandKind: 'initialize',
              ok: true,
              nativeSessionId: 'conv-perf-1',
            },
          ],
        }
      }
      if (command.kind === 'resume') {
        return {
          lines: [],
          nextNativeState: { ...state, sessionId: 'conv-perf-1' },
          immediateControlReplies: [
            {
              commandId: command.commandId,
              commandKind: 'resume',
              ok: true,
              nativeSessionId: 'conv-perf-1',
            },
          ],
        }
      }
      return { lines: [], nextNativeState: state, immediateControlReplies: [] }
    },
    async decode() {
      return {
        securityEvents: [],
        presentation: [],
        controlReplies: [],
        nextNativeState: {},
      }
    },
    async close() {},
  } as unknown as DriverWorkerClient

  const signTurn = (suffix: string) => {
    const tid = createHash('md5').update(`perf:${operationId}:${suffix}`).digest('hex')
    const p: ModelAuthorityPayload = {
      ...payload,
      authorityTurnId: tid,
    }
    const l: TurnLease = {
      ...leaseObj,
      authorityTurnId: tid,
    }
    return {
      authorityTurnId: tid,
      authority: encodeAuthorityEnvelope(p, sign(null, authoritySigningInput(p), privateKey)),
      lease: encodeTurnLeaseEnvelope(l, sign(null, turnLeaseSigningInput(l), privateKey)),
      turnKey: createHash('sha256').update(tid).digest('hex'),
    }
  }

  return {
    dir,
    keys,
    binding,
    spec,
    authority,
    lease,
    turnKey,
    signTurn,
    finance,
    worker,
    encodedCommands,
    scope: {
      capability: binding.capability,
      operationId: binding.operationId,
      sessionKey: binding.sessionKey,
      uid: binding.uid,
      containerDbId: binding.containerDbId,
      dockerId: binding.dockerId,
      generation: binding.generation,
      driverId: binding.driverId,
      engineId: binding.engineId,
    },
    catalog: {
      tools: [
        {
          name: 'Read',
          description: 'Read a file',
          inputSchema: { type: 'object', properties: { file_path: { type: 'string' } } },
        },
      ],
    },
  }
}

test('buildPinnedSshArgs keeps ControlPath=none by default and reuses ControlPath when muxSocketPath is supplied', () => {
  const target = {
    host: '99.144.122.98',
    port: 22022,
    user: 'box',
    keyPath: '/etc/openclaude/key',
    knownHostsPath: '/etc/openclaude/known_hosts',
    controllerSha256: 'a'.repeat(64),
    taskRootPrefix: '/home/box/oc-remotedrv-',
    upstreamModel: 'gemini-4-neon-high',
  }
  const ctrl = `/opt/openclaude/remote-driver/${'a'.repeat(64)}/core/controller.py`
  const root = '/home/box/oc-remotedrv-antigravity-1234567890abcdef'

  const direct = buildPinnedSshArgs(target, ctrl, 'preflight', root)
  assert.ok(direct.includes('ControlMaster=no'))
  assert.ok(direct.includes('ControlPath=none'))
  assert.ok(direct.includes('StrictHostKeyChecking=yes'))
  assert.ok(direct.includes('IdentitiesOnly=yes'))
  assert.ok(direct.includes('ForwardAgent=no'))
  assert.ok(direct.includes('ClearAllForwardings=yes'))

  const muxed = buildPinnedSshArgs(target, ctrl, 'preflight', root, '/run/oc/ssh-mux/m-abc-s0.sock')
  assert.ok(muxed.includes('ControlMaster=no'))
  assert.ok(muxed.includes('ControlPath=/run/oc/ssh-mux/m-abc-s0.sock'))
  assert.ok(!muxed.includes('ControlPath=none'))
  assert.ok(muxed.includes('StrictHostKeyChecking=yes'))
  assert.ok(muxed.includes('IdentitiesOnly=yes'))

  const master = buildPinnedSshMasterArgs(target, '/run/oc/ssh-mux/m-abc-s0.sock')
  assert.ok(master.includes('-MN'))
  assert.ok(master.includes('ControlMaster=yes'))
  assert.ok(master.includes('ControlPersist=no'))
  assert.ok(master.includes('ControlPath=/run/oc/ssh-mux/m-abc-s0.sock'))
  assert.ok(master.includes('ServerAliveInterval=20'))
})

test('RemotePoolSshMuxPool coalesces concurrent acquires, spills at maxChannelsPerMaster, degrades cleanly on failure, and closes cleanly', async (t) => {
  const rootDir = mkdtempSync(join(tmpdir(), 'oc-mux-test-'))
  t.after(() => rmSync(rootDir, { recursive: true, force: true }))
  const muxRootDir = join(rootDir, 'mux')

  const spawned: Array<{ args: string[]; fake: ReturnType<typeof createFakeChild> }> = []
  const readySockets = new Set<string>()
  const pool = new RemotePoolSshMuxPool({
    muxRootDir,
    expectedUid: process.getuid?.(),
    maxChannelsPerMaster: 2,
    maxSlotsPerKey: 2,
    connectTimeoutMs: 2_000,
    readyPollIntervalMs: 10,
    spawnMaster: (args) => {
      const fake = createFakeChild()
      spawned.push({ args, fake })
      const cpArg = args.find((a) => a.startsWith('ControlPath='))!
      const sock = cpArg.slice('ControlPath='.length)
      setTimeout(() => readySockets.add(sock), 25)
      return fake.child
    },
    isSocketReady: async (sock) => readySockets.has(sock),
  })

  const target = {
    host: '99.144.122.98',
    port: 22022,
    user: 'box',
    keyPath: '/etc/openclaude/k',
    knownHostsPath: '/etc/openclaude/kh',
  }

  // Concurrent acquires coalesce onto a single master (slot 0) up to maxChannelsPerMaster=2.
  const [l1, l2] = await Promise.all([pool.acquire(target), pool.acquire(target)])
  assert.ok(l1 && l2)
  assert.equal(spawned.length, 1)
  assert.equal(l1.socketPath, l2.socketPath)
  assert.match(l1.socketPath, /-s0\.sock$/)

  // Slot 0 is now full (2/2): tryAcquireReady returns null, acquire spills to slot 1.
  assert.equal(pool.tryAcquireReady(target), null)
  const l3 = await pool.acquire(target)
  assert.ok(l3)
  assert.equal(spawned.length, 2)
  assert.match(l3.socketPath, /-s1\.sock$/)

  // Releasing l1 opens capacity on slot 0 for instant synchronous tryAcquireReady.
  l1.release()
  const syncLease = pool.tryAcquireReady(target)
  assert.ok(syncLease)
  assert.equal(syncLease.socketPath, l1.socketPath)

  // Clean close kills all master children.
  await pool.close()
  assert.equal(spawned[0]!.fake.killedSignals.length > 0, true)
  assert.equal(spawned[1]!.fake.killedSignals.length > 0, true)
  assert.equal(await pool.acquire(target), null)

  // Master startup failure degrades cleanly to null (never throws).
  const failPool = new RemotePoolSshMuxPool({
    muxRootDir: join(rootDir, 'mux-fail'),
    expectedUid: process.getuid?.(),
    connectTimeoutMs: 1_000,
    readyPollIntervalMs: 10,
    spawnMaster: () => {
      const fake = createFakeChild()
      queueMicrotask(() => fake.finish(255))
      return fake.child
    },
    isSocketReady: async () => false,
  })
  assert.equal(await failPool.acquire(target), null)
  await failPool.close()
})

test('RemotePoolSshHost acquires and releases mux leases on control() and open()', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'oc-host-mux-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const keyPath = join(dir, 'key')
  const khPath = join(dir, 'known_hosts')
  writeFileSync(keyPath, 'dummy', { mode: 0o600 })
  writeFileSync(khPath, 'dummy', { mode: 0o644 })
  chmodSync(keyPath, 0o600)

  const hex64 = 'd'.repeat(64)
  const target = {
    host: '99.144.122.98',
    port: 22022,
    user: 'box',
    keyPath,
    knownHostsPath: khPath,
    controllerSha256: hex64,
    taskRootPrefix: '/home/box/oc-remotedrv-',
    upstreamModel: 'gemini-4-neon-high',
  }
  const spec: RemotePoolLaneSpec = {
    controllerPath: `/opt/openclaude/remote-driver/${hex64}/core/controller.py`,
    controllerSha256: hex64,
    manifest: {
      version: 4,
      root: '/home/box/oc-remotedrv-antigravity-1234567890abcdef',
      driverId: 'antigravity',
      engineId: 'antigravity',
      operationId: randomUUID(),
      runId: randomUUID(),
      generation: '1',
      profileId: 'default',
      authEpoch: hex64,
      model: 'gemini-4-neon-high',
      driverDigest: hex64,
      coreDigest: hex64,
    },
    driverContext: {},
    verifiedProbe: {
      schemaVersion: 4,
      engineId: 'antigravity',
      driverId: 'antigravity',
      driverVersion: '1.0.0',
      source: 'test:fixture',
      freshness: 'cli-observed',
      authPresent: true,
      accountObserved: true,
      cliVersion: '1.5.18',
      cliSha256: hex64,
      models: [],
      rawResponseSha256: hex64,
      observedAt: new Date().toISOString(),
    },
  }

  let acquired = 0
  let released = 0
  const seenMuxArgs: string[] = []
  const host = new RemotePoolSshHost(
    spec,
    (role, _taskRoot, muxSocketPath) => {
      seenMuxArgs.push(`${role}:${muxSocketPath ?? 'none'}`)
      const fake = createFakeChild()
      if (role === 'preflight') {
        queueMicrotask(() => {
          fake.emitStdout(
            JSON.stringify({
              version: 4,
              engineId: 'antigravity',
              kind: 'preflight',
              memoryOk: true,
              activeSessions: 1,
            }),
          )
          fake.finish(0)
        })
      } else if (role === 'provision') {
        queueMicrotask(() => {
          fake.emitStdout(
            JSON.stringify({
              version: 4,
              kind: 'provisioned',
              driverId: spec.manifest.driverId,
              engineId: spec.manifest.engineId,
              operationId: spec.manifest.operationId,
              runId: spec.manifest.runId,
              generation: spec.manifest.generation,
              profileId: spec.manifest.profileId,
              authEpoch: spec.manifest.authEpoch,
            }),
          )
          fake.finish(0)
        })
      }
      return fake.child
    },
    false,
    {
      acquire: async () => {
        acquired += 1
        return {
          socketPath: '/run/test/m-0.sock',
          release: () => {
            released += 1
          },
        }
      },
      tryAcquireReady: () => {
        acquired += 1
        return {
          socketPath: '/run/test/m-0.sock',
          release: () => {
            released += 1
          },
        }
      },
    },
  )

  const pre = await host.preflight()
  assert.equal(pre.memoryOk, true)
  await host.provision({ tools: [] })
  const sockChild = host.open('tool-socket')
  const appChild = host.open('launch')
  assert.deepEqual(seenMuxArgs, [
    'preflight:/run/test/m-0.sock',
    'provision:/run/test/m-0.sock',
    'tool-socket:/run/test/m-0.sock',
    'launch:/run/test/m-0.sock',
  ])
  assert.equal(acquired, 4)
  assert.equal(released, 2)
  sockChild.kill('SIGTERM')
  appChild.kill('SIGTERM')
  await Promise.resolve() // fake.kill queues close in a microtask
  assert.equal(released, 4)
  void target
})

test('RemotePoolRelay forwards effort on initialize/resume, skips fresh preflight, and opens tool-socket + launch in parallel', async (t) => {
  const fx = makeSignedAdmitFixtures(t)
  const turn1 = fx.signTurn('cap-socket')
  let preflightCalls = 0
  const openOrder: string[] = []
  let sockFake: ReturnType<typeof createFakeChild> | undefined
  let appFake: ReturnType<typeof createFakeChild> | undefined
  let launchOpenedWhileSocketStillPending = false

  const host: RemotePoolHostPort = {
    async preflight() {
      preflightCalls += 1
      return { memoryOk: true, activeSessions: 1 }
    },
    async provision() {},
    open(role) {
      openOrder.push(role)
      const fake = createFakeChild()
      if (role === 'tool-socket') {
        sockFake = fake
        // Deliberately delay socket-ready until launch has also been opened!
        setTimeout(() => {
          fake.emitStdout(
            JSON.stringify({
              version: REMOTE_DRIVER_PROTOCOL_VERSION,
              driverId: fx.binding.driverId,
              engineId: fx.binding.engineId,
              operationId: fx.binding.operationId,
              runId: fx.binding.runId,
              generation: fx.binding.generation,
              kind: 'socket-ready',
            }),
          )
        }, 40)
      } else {
        appFake = fake
        if (sockFake && openOrder.includes('tool-socket')) {
          launchOpenedWhileSocketStillPending = true
        }
        setTimeout(() => {
          fake.emitStdout(
            JSON.stringify({
              version: REMOTE_DRIVER_PROTOCOL_VERSION,
              seq: 1,
              driverId: fx.binding.driverId,
              engineId: fx.binding.engineId,
              operationId: fx.binding.operationId,
              runId: fx.binding.runId,
              generation: fx.binding.generation,
              profileId: fx.binding.profileId,
              authEpoch: fx.binding.authEpoch,
              kind: 'ready',
            }),
          )
        }, 15)
      }
      return fake.child
    },
    async stop() {
      sockFake?.finish(0)
      appFake?.finish(0)
      return { remoteStopped: true }
    },
  }

  const relay = new RemotePoolRelay({
    binding: fx.binding,
    keys: fx.keys,
    host,
    spec: fx.spec,
    journalDir: join(fx.dir, 'journal-1'),
    finance: fx.finance,
    worker: fx.worker,
    initialPreflightPassedAt: Date.now(),
  })

  // Reject invalid effort cleanly before starting host.
  await assert.rejects(
    relay.handleControl('/admit', {
      ...fx.scope,
      authority: fx.authority,
      lease: fx.lease,
      turnKey: fx.turnKey,
      catalog: fx.catalog,
      effort: 'bad effort with spaces!',
    }),
    /REMOTE_ADMIT_EFFORT_INVALID/,
  )

  // Rebuild with fresh authority replay set for valid admit with effort='xhigh'.
  const fx2 = makeSignedAdmitFixtures(t)
  const turn2 = fx2.signTurn('cap-race')
  const relay2 = new RemotePoolRelay({
    binding: fx2.binding,
    keys: fx2.keys,
    host: {
      ...host,
      open(role) {
        openOrder.push(role)
        const fake = createFakeChild()
        if (role === 'tool-socket') {
          sockFake = fake
          setTimeout(() => {
            fake.emitStdout(
              JSON.stringify({
                version: REMOTE_DRIVER_PROTOCOL_VERSION,
                driverId: fx2.binding.driverId,
                engineId: fx2.binding.engineId,
                operationId: fx2.binding.operationId,
                runId: fx2.binding.runId,
                generation: fx2.binding.generation,
                kind: 'socket-ready',
              }),
            )
          }, 40)
        } else {
          appFake = fake
          if (sockFake) launchOpenedWhileSocketStillPending = true
          setTimeout(() => {
            fake.emitStdout(
              JSON.stringify({
                version: REMOTE_DRIVER_PROTOCOL_VERSION,
                seq: 1,
                driverId: fx2.binding.driverId,
                engineId: fx2.binding.engineId,
                operationId: fx2.binding.operationId,
                runId: fx2.binding.runId,
                generation: fx2.binding.generation,
                profileId: fx2.binding.profileId,
                authEpoch: fx2.binding.authEpoch,
                kind: 'ready',
              }),
            )
          }, 15)
        }
        return fake.child
      },
    },
    spec: fx2.spec,
    journalDir: join(fx2.dir, 'journal-2'),
    finance: fx2.finance,
    worker: fx2.worker,
    initialPreflightPassedAt: Date.now(),
  })

  const res = await relay2.handleControl('/admit', {
    ...fx2.scope,
    authority: fx2.authority,
    lease: fx2.lease,
    turnKey: fx2.turnKey,
    catalog: fx2.catalog,
    effort: 'xhigh',
  })
  assert.equal(res.ready, true)
  assert.equal(preflightCalls, 0, 'fresh initialPreflightPassedAt must skip duplicate host.preflight()')
  assert.equal(
    launchOpenedWhileSocketStillPending,
    true,
    'open(launch) must start concurrently before socket-ready arrives',
  )
  const initCmd = fx2.encodedCommands.find((c) => c.kind === 'initialize')
  const resumeCmd = fx2.encodedCommands.find((c) => c.kind === 'resume')
  assert.equal(initCmd?.kind === 'initialize' ? initCmd.effort : undefined, 'xhigh')
  assert.equal(resumeCmd?.kind === 'resume' ? resumeCmd.effort : undefined, 'xhigh')

  // Abandon undispatched turn (sets localStopped=true) before stopping relay cleanly.
  await relay2.handleControl('/abandon', { ...fx2.scope, turnKey: fx2.turnKey })
  await relay2.handleControl('/stop', fx2.scope)
  sockFake?.finish(0)
  appFake?.finish(0)
})

test('RemotePoolRelay still executes host.preflight() when initialPreflightPassedAt is stale, and fast-fails peer channel on parallel open error', async (t) => {
  const fx = makeSignedAdmitFixtures(t)
  const turn1 = fx.signTurn('cap-socket')
  let preflightCalls = 0
  let sockFake: ReturnType<typeof createFakeChild> | undefined
  let appFake: ReturnType<typeof createFakeChild> | undefined

  const host: RemotePoolHostPort = {
    async preflight() {
      preflightCalls += 1
      return { memoryOk: true, activeSessions: 1 }
    },
    async provision() {},
    open(role) {
      const fake = createFakeChild()
      if (role === 'tool-socket') {
        sockFake = fake
        // Fail tool-socket immediately while launch stays silent (must NOT hang for 30s timeout!).
        setTimeout(() => fake.finish(1), 20)
      } else {
        appFake = fake
      }
      return fake.child
    },
    async stop() {
      sockFake?.finish(0)
      appFake?.finish(0)
      return { remoteStopped: true }
    },
  }

  const relay = new RemotePoolRelay({
    binding: fx.binding,
    keys: fx.keys,
    host,
    spec: fx.spec,
    journalDir: join(fx.dir, 'journal-stale'),
    finance: fx.finance,
    worker: fx.worker,
    initialPreflightPassedAt: Date.now() - 120_000,
  })

  const startedAt = Date.now()
  await assert.rejects(
    relay.handleControl('/admit', {
      ...fx.scope,
      authority: fx.authority,
      lease: fx.lease,
      turnKey: fx.turnKey,
      catalog: fx.catalog,
    }),
    /REMOTE_TOOL_SOCKET_EXIT_UNKNOWN/,
  )
  const elapsedMs = Date.now() - startedAt
  assert.equal(preflightCalls, 1, 'stale initialPreflightPassedAt must run host.preflight()')
  assert.ok(elapsedMs < 3_000, `expected fast peer cancellation, got ${elapsedMs}ms`)
  assert.ok((appFake?.killedSignals.length ?? 0) > 0, 'silent peer launch child must be killed on sibling failure')
})

test('Bug 1B: RemotePoolSshHost retries transient exit-126 recycle-app/fence-stop/prove-stopped, falls back from dead mux on exit 255, and fails closed on persistent/proof errors', async () => {
  const hex64 = 'e'.repeat(64)
  const bootId = randomUUID()
  const manifest = {
    version: 4 as const,
    root: '/home/box/oc-remotedrv-antigravity-bug1b1234567890abcd',
    driverId: 'antigravity',
    engineId: 'antigravity',
    operationId: randomUUID(),
    runId: randomUUID(),
    generation: '1',
    profileId: 'default',
    authEpoch: hex64,
    model: 'gemini-4-neon-high',
    driverDigest: hex64,
    coreDigest: hex64,
  }
  const spec: RemotePoolLaneSpec = {
    controllerPath: `/opt/openclaude/remote-driver/${hex64}/core/controller.py`,
    controllerSha256: hex64,
    manifest,
    driverContext: {},
    verifiedProbe: {
      schemaVersion: 4,
      engineId: 'antigravity',
      driverId: 'antigravity',
      driverVersion: '1.0.0',
      source: 'test:fixture',
      freshness: 'cli-observed',
      authPresent: true,
      accountObserved: true,
      cliVersion: '1.5.18',
      cliSha256: hex64,
      models: [],
      rawResponseSha256: hex64,
      observedAt: new Date().toISOString(),
    },
  }
  const scopeProof = (unit: string) => ({
    driverId: manifest.driverId,
    engineId: manifest.engineId,
    operationId: manifest.operationId,
    runId: manifest.runId,
    generation: manifest.generation,
    profileId: manifest.profileId,
    authEpoch: manifest.authEpoch,
    bootId,
    unit,
    cgroup: `/user.slice/${unit}`,
    populated: 0,
    domainRemoved: true,
    dev: 42,
    inode: 1001,
  })
  const identityFields = {
    version: 4,
    driverId: manifest.driverId,
    engineId: manifest.engineId,
    operationId: manifest.operationId,
    runId: manifest.runId,
    generation: manifest.generation,
    profileId: manifest.profileId,
    authEpoch: manifest.authEpoch,
  }

  // 1. Transient exit-126 (REMOTE_SCOPE_STOP_UNKNOWN race) on recycle-app, fence-stop, and prove-stopped
  //    PLUS dead mux exit-255 fallback to direct SSH on provision!
  const calls: Array<{ role: string; mux: string | undefined }> = []
  let provisionAttempts = 0
  let recycleAttempts = 0
  let fenceAttempts = 0
  let proveAttempts = 0
  let muxReleased = 0

  const host = new RemotePoolSshHost(
    spec,
    (role, _taskRoot, muxSocketPath) => {
      calls.push({ role, mux: muxSocketPath })
      const fake = createFakeChild()
      if (role === 'provision') {
        provisionAttempts += 1
        queueMicrotask(() => {
          if (provisionAttempts === 1) {
            // Simulate stale ControlMaster mux socket failing with SSH exit 255 and 0 rows
            fake.finish(255)
          } else {
            fake.emitStdout(JSON.stringify({ ...identityFields, kind: 'provisioned' }))
            fake.finish(0)
          }
        })
      } else if (role === 'recycle-app') {
        recycleAttempts += 1
        queueMicrotask(() => {
          if (recycleAttempts === 1) {
            // Simulate systemd cgroup teardown lag causing controller.py exit 126
            fake.finish(126)
          } else {
            fake.emitStdout(
              JSON.stringify({
                ...identityFields,
                kind: 'app-recycled',
                appStopped: true,
                bootId,
                scopes: [scopeProof('oc-app.scope')],
              }),
            )
            fake.finish(0)
          }
        })
      } else if (role === 'fence-stop') {
        fenceAttempts += 1
        queueMicrotask(() => {
          if (fenceAttempts === 1) {
            fake.finish(126)
          } else {
            fake.emitStdout(
              JSON.stringify({
                ...identityFields,
                remoteStopped: true,
                bootId,
                scopes: [scopeProof('oc-app.scope')],
              }),
            )
            fake.finish(0)
          }
        })
      } else if (role === 'prove-stopped') {
        proveAttempts += 1
        queueMicrotask(() => {
          if (proveAttempts === 1) {
            fake.finish(126)
          } else {
            fake.emitStdout(
              JSON.stringify({
                ...identityFields,
                remoteStopped: true,
                bootId,
                scopes: [scopeProof('oc-app.scope')],
              }),
            )
            fake.finish(0)
          }
        })
      }
      return fake.child
    },
    false,
    {
      acquire: async () => ({
        socketPath: '/run/test/mux-bug1b.sock',
        release: () => {
          muxReleased += 1
        },
      }),
      tryAcquireReady: () => null,
    },
    [5, 5, 5],
  )

  // Provision falls back from mux exit 255 -> direct SSH (mux === undefined) and succeeds!
  await host.provision({ tools: [] })
  assert.deepEqual(
    calls.filter((c) => c.role === 'provision'),
    [
      { role: 'provision', mux: '/run/test/mux-bug1b.sock' },
      { role: 'provision', mux: undefined },
    ],
  )

  const launchChild = host.open('launch')
  // recycleApp() retries transient exit-126 once and succeeds with verified app-recycled proof!
  const recycled = await host.recycleApp()
  assert.equal(recycled.appStopped, true)
  assert.equal(recycleAttempts, 2)

  // stop() retries transient exit-126 on BOTH fence-stop and prove-stopped and converges cleanly!
  const stopped = await host.stop()
  assert.equal(stopped.remoteStopped, true)
  assert.equal(fenceAttempts, 2)
  assert.equal(proveAttempts, 2)
  assert.ok(muxReleased >= 5, 'every mux lease acquired across retries must be released')
  launchChild.kill('SIGTERM')

  // 2. Persistent failure on recycle-app still fails closed with REMOTE_HOST_CONTROL_FAILED after bounded retries,
  //    and non-retryable roles (preflight) do NOT retry exit 126.
  let persistentRecycleAttempts = 0
  let preflightAttempts = 0
  const failingHost = new RemotePoolSshHost(
    spec,
    (role) => {
      const fake = createFakeChild()
      if (role === 'preflight') {
        preflightAttempts += 1
        queueMicrotask(() => fake.finish(126))
      } else if (role === 'provision') {
        queueMicrotask(() => {
          fake.emitStdout(JSON.stringify({ ...identityFields, kind: 'provisioned' }))
          fake.finish(0)
        })
      } else if (role === 'recycle-app') {
        persistentRecycleAttempts += 1
        queueMicrotask(() => fake.finish(126))
      }
      return fake.child
    },
    false,
    undefined,
    [2, 2],
  )

  await assert.rejects(() => failingHost.preflight(), /^Error: REMOTE_HOST_CONTROL_FAILED$/)
  assert.equal(preflightAttempts, 1, 'preflight must NOT retry exit 126')

  await failingHost.provision({ tools: [] })
  const launchChild2 = failingHost.open('launch')
  await assert.rejects(() => failingHost.recycleApp(), /^Error: REMOTE_HOST_CONTROL_FAILED$/)
  assert.equal(persistentRecycleAttempts, 3, 'recycle-app must attempt 1 initial + 2 configured retries then fail closed')
  launchChild2.kill('SIGTERM')

  // 3. Invalid recycle proof fails closed immediately without retrying!
  let badProofAttempts = 0
  const badProofHost = new RemotePoolSshHost(
    spec,
    (role) => {
      const fake = createFakeChild()
      if (role === 'provision') {
        queueMicrotask(() => {
          fake.emitStdout(JSON.stringify({ ...identityFields, kind: 'provisioned' }))
          fake.finish(0)
        })
      } else if (role === 'recycle-app') {
        badProofAttempts += 1
        queueMicrotask(() => {
          fake.emitStdout(JSON.stringify({ ...identityFields, kind: 'app-recycled', appStopped: false, bootId, scopes: [] }))
          fake.finish(0)
        })
      }
      return fake.child
    },
    false,
    undefined,
    [2, 2],
  )
  await badProofHost.provision({ tools: [] })
  const launchChild3 = badProofHost.open('launch')
  await assert.rejects(() => badProofHost.recycleApp(), /REMOTE_APP_RECYCLE_PROOF_INVALID/)
  assert.equal(badProofAttempts, 1, 'invalid app-recycled proof must fail closed without retrying')
  launchChild3.kill('SIGTERM')
})

test('Bug 1B e2e: warm RemotePoolRelay project-switch instructions change survives transient recycle-app exit-126 via RemotePoolSshHost retry without fencing', async (t) => {
  const fx = makeSignedAdmitFixtures(t)
  const turn1 = fx.signTurn('cap-socket')
  const bootId = randomUUID()
  const identityFields = {
    version: REMOTE_DRIVER_PROTOCOL_VERSION,
    driverId: fx.binding.driverId,
    engineId: fx.binding.engineId,
    operationId: fx.binding.operationId,
    runId: fx.binding.runId,
    generation: fx.binding.generation,
    profileId: fx.binding.profileId,
    authEpoch: fx.binding.authEpoch,
  }
  const scopeProof = {
    ...identityFields,
    bootId,
    unit: 'oc-app.scope',
    cgroup: '/user.slice/oc-app.scope',
    populated: 0,
    domainRemoved: true,
    dev: 42,
    inode: 2002,
  }

  let recycleAttempts = 0
  let reprovisionAttempts = 0
  let launchCount = 0
  let sockFake: ReturnType<typeof createFakeChild> | undefined
  let appFake: ReturnType<typeof createFakeChild> | undefined

  const host = new RemotePoolSshHost(
    fx.spec,
    (role) => {
      const fake = createFakeChild()
      if (role === 'provision') {
        queueMicrotask(() => {
          fake.emitStdout(JSON.stringify({ ...identityFields, kind: 'provisioned' }))
          fake.finish(0)
        })
      } else if (role === 'reprovision-app') {
        reprovisionAttempts += 1
        queueMicrotask(() => {
          fake.emitStdout(JSON.stringify({ ...identityFields, kind: 'reprovisioned' }))
          fake.finish(0)
        })
      } else if (role === 'recycle-app') {
        recycleAttempts += 1
        queueMicrotask(() => {
          if (recycleAttempts === 1) {
            // First recycle-app hits transient cgroup teardown race (exit 126)
            fake.finish(126)
          } else {
            fake.emitStdout(
              JSON.stringify({
                ...identityFields,
                kind: 'app-recycled',
                appStopped: true,
                bootId,
                scopes: [scopeProof],
              }),
            )
            fake.finish(0)
          }
        })
      } else if (role === 'tool-socket') {
        sockFake = fake
        queueMicrotask(() => {
          fake.emitStdout(JSON.stringify({ ...identityFields, kind: 'socket-ready' }))
        })
      } else if (role === 'launch') {
        launchCount += 1
        appFake = fake
        queueMicrotask(() => {
          fake.emitStdout(JSON.stringify({ ...identityFields, seq: 1, kind: 'ready' }))
        })
      } else if (role === 'fence-stop' || role === 'prove-stopped') {
        queueMicrotask(() => {
          fake.emitStdout(
            JSON.stringify({
              ...identityFields,
              remoteStopped: true,
              bootId,
              scopes: [scopeProof],
            }),
          )
          fake.finish(0)
        })
      }
      return fake.child
    },
    false,
    undefined,
    [5, 5],
  )

  const relay = new RemotePoolRelay({
    binding: fx.binding,
    keys: fx.keys,
    host,
    spec: fx.spec,
    journalDir: join(fx.dir, 'journal-bug1b-e2e'),
    finance: fx.finance,
    worker: fx.worker,
    initialPreflightPassedAt: Date.now(),
  })

  // Turn 1: cold launch with Project A prompt instructions, then settle cleanly via abandon.
  const admit1 = await relay.handleControl('/admit', {
    ...fx.scope,
    authority: fx.authority,
    lease: fx.lease,
    turnKey: fx.turnKey,
    catalog: fx.catalog,
    instructions: 'PROJECT_MEMORY: project-A',
  })
  assert.equal(admit1.ready, true)
  assert.equal(launchCount, 1)
  await relay.handleControl('/abandon', { ...fx.scope, turnKey: fx.turnKey })

  // Turn 2: after session_runner_replace on project switch, warm lane receives changed instructions.
  // Sign a fresh authorityTurnId for the same binding/lane!
  const turn2 = fx.signTurn('turn-2')

  // Turn 2 triggers recycleWarmApp(true) -> first recycle-app exits 126 -> retry succeeds -> reprovision -> launch!
  const admit2 = await relay.handleControl('/admit', {
    ...fx.scope,
    authority: turn2.authority,
    lease: turn2.lease,
    turnKey: turn2.turnKey,
    catalog: fx.catalog,
    instructions: 'PROJECT_MEMORY: project-B',
  })
  assert.equal(admit2.ready, true, 'warm lane project switch must succeed despite transient recycle-app exit 126')
  assert.equal(recycleAttempts, 2, 'recycle-app must recover on attempt 2')
  assert.equal(reprovisionAttempts, 1, 'reprovision-app must run once after recycled app proof')
  assert.equal(launchCount, 2, 'warm lane must relaunch cleanly with updated instructions')

  await relay.handleControl('/abandon', { ...fx.scope, turnKey: turn2.turnKey })
  await relay.handleControl('/stop', fx.scope)
  sockFake?.finish(0)
  appFake?.finish(0)
})

test('OCV5-1132: RemotePoolRelay parses tool-socket REMOTE_NODE_PROFILE_CAPACITY_EXHAUSTED frame and preserves it over REMOTE_TOOL_SOCKET_EXIT_UNKNOWN race', async (t) => {
  const fx = makeSignedAdmitFixtures(t)
  const turn1 = fx.signTurn('cap-socket')

  // Case 1: Upgraded remote node emits structured REMOTE_NODE_PROFILE_CAPACITY_EXHAUSTED on tool-socket.
  const stopReasons1: Array<{ nodeAdmissionRejected?: boolean; nodeAdmissionReason?: string }> = []
  const finance1 = {
    async admit(input: Parameters<typeof fx.finance.admit>[0]) {
      const turn = await fx.finance.admit(input)
      return {
        ...turn,
        async stop(stopInput: Parameters<typeof turn.stop>[0]) {
          stopReasons1.push({
            nodeAdmissionRejected: stopInput.nodeAdmissionRejected,
            nodeAdmissionReason: stopInput.nodeAdmissionReason,
          })
          await turn.stop(stopInput)
        },
      }
    },
  }
  let sock1: ReturnType<typeof createFakeChild> | undefined
  let app1: ReturnType<typeof createFakeChild> | undefined
  const host1: RemotePoolHostPort = {
    async preflight() {
      return { memoryOk: true, activeSessions: 0 }
    },
    async provision() {},
    open(role) {
      const fake = createFakeChild()
      if (role === 'tool-socket') {
        sock1 = fake
        setImmediate(() => {
          fake.emitStdout(
            JSON.stringify({
              version: 4,
              kind: 'error',
              code: 'REMOTE_NODE_PROFILE_CAPACITY_EXHAUSTED',
              cap: 8,
              capDrift: false,
            }),
          )
          fake.finish(126)
        })
      } else {
        app1 = fake
      }
      return fake.child
    },
    async stop() {
      sock1?.finish(0)
      app1?.finish(0)
      return { remoteStopped: true }
    },
  }
  const relay1 = new RemotePoolRelay({
    binding: fx.binding,
    keys: fx.keys,
    host: host1,
    spec: fx.spec,
    journalDir: join(fx.dir, 'journal-cap-socket'),
    finance: finance1,
    worker: fx.worker,
    initialPreflightPassedAt: Date.now(),
  })
  await assert.rejects(
    relay1.handleControl('/admit', {
      ...fx.scope,
      authority: turn1.authority,
      lease: turn1.lease,
      turnKey: turn1.turnKey,
      catalog: fx.catalog,
    }),
    (err: unknown) =>
      err instanceof Error &&
      (err as { code?: string; cap?: number; capDrift?: boolean }).code ===
        'REMOTE_NODE_PROFILE_CAPACITY_EXHAUSTED' &&
      (err as { cap?: number }).cap === 8 &&
      (err as { capDrift?: boolean }).capDrift === false &&
      /并发槽位已满/.test(err.message),
  )
  await relay1.handleControl('/tool/stopped', {
    ...fx.scope,
    authorityTurnId: turn1.authorityTurnId,
    turnKey: turn1.turnKey,
  })
  assert.equal(relay1.fenceReason, 'REMOTE_NODE_PROFILE_CAPACITY_EXHAUSTED')
  assert.equal(stopReasons1[0]?.nodeAdmissionRejected, true)
  assert.equal(stopReasons1[0]?.nodeAdmissionReason, 'REMOTE_NODE_PROFILE_CAPACITY_EXHAUSTED')

  // Case 2: Un-upgraded remote node race — tool-socket exits 126 with no stdout BEFORE launch
  // emits structured REMOTE_NODE_PROFILE_CAPACITY_EXHAUSTED. Relay MUST preserve the real capacity error!
  const fx2 = makeSignedAdmitFixtures(t)
  const turn2 = fx2.signTurn('cap-race')
  let sock2: ReturnType<typeof createFakeChild> | undefined
  let app2: ReturnType<typeof createFakeChild> | undefined
  const host2: RemotePoolHostPort = {
    async preflight() {
      return { memoryOk: true, activeSessions: 0 }
    },
    async provision() {},
    open(role) {
      const fake = createFakeChild()
      if (role === 'tool-socket') {
        sock2 = fake
        setTimeout(() => fake.finish(126), 10)
      } else {
        app2 = fake
        setTimeout(() => {
          fake.emitStdout(
            JSON.stringify({
              version: 4,
              driverId: fx2.spec.manifest.driverId,
              engineId: fx2.spec.manifest.engineId,
              operationId: fx2.spec.manifest.operationId,
              runId: fx2.spec.manifest.runId,
              generation: fx2.spec.manifest.generation,
              profileId: fx2.spec.manifest.profileId,
              authEpoch: fx2.spec.manifest.authEpoch,
              kind: 'error',
              seq: 1,
              code: 'REMOTE_NODE_PROFILE_CAPACITY_EXHAUSTED',
              cap: 5,
              capDrift: true,
            }),
          )
          fake.finish(126)
        }, 40)
      }
      return fake.child
    },
    async stop() {
      sock2?.finish(0)
      app2?.finish(0)
      return { remoteStopped: true }
    },
  }
  const relay2 = new RemotePoolRelay({
    binding: fx2.binding,
    keys: fx2.keys,
    host: host2,
    spec: fx2.spec,
    journalDir: join(fx2.dir, 'journal-cap-race'),
    finance: fx2.finance,
    worker: fx2.worker,
    initialPreflightPassedAt: Date.now(),
  })
  await assert.rejects(
    relay2.handleControl('/admit', {
      ...fx2.scope,
      authority: turn2.authority,
      lease: turn2.lease,
      turnKey: turn2.turnKey,
      catalog: fx2.catalog,
    }),
    (err: unknown) =>
      err instanceof Error &&
      (err as { code?: string; cap?: number; capDrift?: boolean }).code ===
        'REMOTE_NODE_PROFILE_CAPACITY_EXHAUSTED' &&
      (err as { cap?: number }).cap === 5 &&
      (err as { capDrift?: boolean }).capDrift === true,
  )
  await relay2.handleControl('/tool/stopped', {
    ...fx2.scope,
    authorityTurnId: turn2.authorityTurnId,
    turnKey: turn2.turnKey,
  })
  assert.equal(relay2.fenceReason, 'REMOTE_NODE_PROFILE_CAPACITY_EXHAUSTED')
})

describe('RemotePool startup: probe-only SSH and local hosts', () => {
  const CONTROLLER_SHA = 'a'.repeat(64)
  const DRIVER_SHA = 'b'.repeat(64)
  const CORE_SHA = 'c'.repeat(64)

  function createMockChild(stdoutText: string, exitCode = 0): ChildProcessWithoutNullStreams {
    const stdin = new PassThrough()
    const stdout = new PassThrough()
    const stderr = new PassThrough()
    const emitter = new EventEmitter() as ChildProcessWithoutNullStreams
    Object.assign(emitter, { stdin, stdout, stderr, kill: () => true })
    stdin.on('finish', () => {
      setImmediate(() => {
        if (stdoutText) stdout.write(stdoutText)
        stdout.end()
        stderr.end()
        emitter.emit('close', exitCode)
      })
    })
    return emitter
  }

  test('RemotePoolProbeHost.forSshTarget pins probe-only role and exposes no execution methods', async () => {
    const dir = mkdtempSync('/tmp/oc-drvtest-probehost-')
    try {
      const keyPath = join(dir, 'v4_cc_id_ed25519')
      const knownHostsPath = join(dir, 'known_hosts')
      writeFileSync(keyPath, 'dummy-key')
      writeFileSync(knownHostsPath, 'example.com ssh-ed25519 AAAA\n')
      chmodSync(keyPath, 0o600)
      chmodSync(knownHostsPath, 0o644)

      const target = {
        host: 'node1.internal',
        port: 2222,
        user: 'agent',
        keyPath,
        knownHostsPath,
        controllerSha256: CONTROLLER_SHA,
        taskRootPrefix: '/home/agent/oc-remotedrv-',
        upstreamModel: 'claude-sonnet-5',
      }
      const spec: RemotePoolProbeSpec = {
        controllerPath: `/opt/openclaude/remote-driver/${CONTROLLER_SHA}/core/controller.py`,
        controllerSha256: CONTROLLER_SHA,
        driverId: 'cc',
        profileId: 'default',
        probeRoot: '/home/agent/oc-remotedrv-probe-cc-12345678',
      }

      assert.throws(
        () =>
          RemotePoolProbeHost.forSshTarget(target, {
            ...spec,
            probeRoot: '/home/agent/oc-remotedrv-cc-12345678',
          }),
        /REMOTE_PROBE_ROOT_INVALID/,
      )
      assert.throws(
        () =>
          RemotePoolProbeHost.forSshTarget(target, {
            ...spec,
            probeRoot: '/home/agent/oc-remoteprobe-cc-12345678',
          }),
        /REMOTE_PROBE_ROOT_INVALID/,
      )
      assert.throws(
        () => RemotePoolProbeHost.forSshTarget({ ...target, user: 'root' }, spec),
        /REMOTE_SSH_TARGET_OR_CONTROLLER_INVALID/,
      )

      const rootStat: typeof lstatSync = ((
        pathArg: Parameters<typeof lstatSync>[0],
        opts?: Parameters<typeof lstatSync>[1],
      ) => {
        const st = lstatSync(pathArg, opts as never)
        return Object.assign(Object.create(Object.getPrototypeOf(st)), st, { uid: 0 })
      }) as typeof lstatSync
      const nonRootStat: typeof lstatSync = ((
        pathArg: Parameters<typeof lstatSync>[0],
        opts?: Parameters<typeof lstatSync>[1],
      ) => {
        const st = lstatSync(pathArg, opts as never)
        return Object.assign(Object.create(Object.getPrototypeOf(st)), st, { uid: 1000 })
      }) as typeof lstatSync

      assert.throws(
        () => RemotePoolProbeHost.forSshTarget(target, spec, undefined, nonRootStat),
        /REMOTE_SSH_KEY_OR_KNOWN_HOSTS_UNSAFE/,
      )

      chmodSync(keyPath, 0o644)
      assert.throws(
        () => RemotePoolProbeHost.forSshTarget(target, spec, undefined, rootStat),
        /REMOTE_SSH_KEY_PERMISSIONS_UNSAFE/,
      )
      chmodSync(keyPath, 0o600)

      const linkKey = join(dir, 'symlink_key')
      symlinkSync(keyPath, linkKey)
      assert.throws(
        () =>
          RemotePoolProbeHost.forSshTarget({ ...target, keyPath: linkKey }, spec, undefined, rootStat),
        /REMOTE_SSH_KEY_OR_KNOWN_HOSTS_UNSAFE/,
      )

      let capturedArgs: string[] = []
      const hostObj = RemotePoolProbeHost.forSshTarget(
        target,
        spec,
        (args) => {
        capturedArgs = args
        const snapshot: RemoteProbeSnapshot = {
          schemaVersion: 4,
          driverId: 'cc',
          engineId: 'cc',
          driverVersion: '1.0.0',
          source: 'cc:live-probe',
          freshness: 'cli-observed',
          observedAt: '2026-11-11T04:00:00Z',
          authPresent: true,
          accountObserved: true,
          cliVersion: '2.1.0',
          cliSha256: 'd'.repeat(64),
          bridgeSha256: 'e'.repeat(64),
          models: [
            {
              upstreamModelId: 'claude-sonnet-5',
              displayName: 'Claude Sonnet 5',
              supportedEfforts: ['low', 'medium', 'high'],
              defaultEffort: 'medium',
              supportsAdaptiveThinking: true,
              supportsVision: true,
            },
          ],
          rawResponseSha256: '0'.repeat(64),
        }
        const frame = {
          version: 4,
          kind: 'probe-result',
          snapshot,
          driverDigest: DRIVER_SHA,
          coreDigest: CORE_SHA,
          probeFingerprint: '1'.repeat(64),
        }
        return createMockChild(`${JSON.stringify(frame)}\n`)
        },
        rootStat,
      )

      // Probe-only transport must not expose lane execution or stop methods
      assert.equal('open' in hostObj, false)
      assert.equal('stop' in hostObj, false)
      assert.equal('verifiedProbe' in spec, false)

      const out = await hostObj.probe({ cliPath: '/usr/bin/claude' })
      assert.equal(out.snapshot.driverId, 'cc')
      assert.equal(out.driverDigest, DRIVER_SHA)
      assert.equal(out.coreDigest, CORE_SHA)
      const remoteCmd = capturedArgs.at(-1) ?? ''
      assert.ok(remoteCmd.includes("'probe'"), `expected probe role in SSH command: ${remoteCmd}`)
      assert.ok(
        remoteCmd.includes("'/home/agent/oc-remotedrv-probe-cc-12345678'"),
        `expected probeRoot in SSH command: ${remoteCmd}`,
      )
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  test('RemotePoolProbeHost.forLocalSandbox executes probe against real controller with example_echo', async () => {
    const dir = mkdtempSync('/tmp/oc-drvtest-probe-local-')
    try {
      const repoRoot = join(fileURLToPath(new URL('../../../../', import.meta.url)))
      const controllerPath = join(repoRoot, 'scripts/agent-remote/core/controller.py')
      const spec: RemotePoolProbeSpec = {
        controllerPath,
        controllerSha256: CONTROLLER_SHA,
        driverId: 'example_echo',
        profileId: 'default',
        probeRoot: join(dir, 'run-probe-echo'),
      }
      assert.throws(
        () =>
          RemotePoolProbeHost.forLocalSandbox({
            ...spec,
            probeRoot: '/tmp/not-drvtest-probe',
          }),
        /REMOTE_LOCAL_SANDBOX_ROOT_FORBIDDEN/,
      )
      const resRoot = join(dir, 'res')
      const fakeSys = join(dir, 'sys')
      mkdirSync(resRoot, { recursive: true, mode: 0o700 })
      mkdirSync(fakeSys, { recursive: true, mode: 0o700 })
      const hostObj = RemotePoolProbeHost.forLocalSandbox(spec, {
        OC_REMOTE_RESOURCE_ROOT: resRoot,
        OC_REMOTE_TEST_FAKE_SYSTEMD_DIR: fakeSys,
        OC_REMOTE_NODE_MEMORY_BUDGET: String(4096 * 1024 * 1024),
        OC_REMOTE_TEST_MEM_AVAILABLE_BYTES: String(4096 * 1024 * 1024),
      })
      const out = await hostObj.probe({ probeRoot: spec.probeRoot })
      assert.equal(out.snapshot.driverId, 'example_echo')
      assert.equal(out.snapshot.authPresent, true)
      assert.ok(out.snapshot.models.length >= 1)
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })
})
