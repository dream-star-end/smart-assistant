/**
 * Regression tests for OCV5-1002 P0-1 and P1-2:
 * - P0-1: Remote 30-min turn lease renewal `MODEL_CONFIG_CHANGED` (and other non-fenced
 *   non-retryable codes) gracefully stops further renewal without fencing the live turn,
 *   while `FENCED_TURN_LEASE_CODES` (`TURN_NOT_ACTIVE`, `TURN_FINALIZED`, `TURN_KEY_MISMATCH`)
 *   continue to fail closed and fence the lane.
 * - P1-2: Same-backend container session replacement (e.g. `projectId` bound between Turn 1
 *   and Turn 2 while Master reuses the same live `operationId` + `generation`) performs
 *   local-only detach without sending `/stop` over the shared `relay.sock`, AND host-side
 *   `RemoteLaneRuntime.ensureLane` serializes per session and verifies `relay.sock` / `binding.json`
 *   exist and `controlServer.listening` before returning a reused lane.
 */
import assert from 'node:assert/strict'
import { createHash, generateKeyPairSync, randomBytes, randomUUID, sign } from 'node:crypto'
import { once } from 'node:events'
import { existsSync, mkdirSync, mkdtempSync, rmSync, unlinkSync, writeFileSync } from 'node:fs'
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http'
import { join } from 'node:path'
import { describe, it } from 'node:test'
import {
  REMOTE_DRIVER_BACKEND,
  REMOTE_DRIVER_PROTOCOL_VERSION,
  authoritySigningInput,
  buildRemoteReceiptV4,
  encodeAuthorityEnvelope,
  encodeAuthorityKeyring,
  encodeTurnLeaseEnvelope,
  parseAuthorityKeyring,
  remoteCanonicalSha256,
  turnLeaseSigningInput,
  type AuthorityKeyring,
  type ModelAuthorityPayload,
  type RemoteDriverExecutionBackend,
  type RemoteExecutionBackend,
  type TurnLease,
} from '@openclaude/protocol'
import type { AgentDef, OpenClaudeConfig } from '@openclaude/storage'
import { FENCED_TURN_LEASE_CODES } from '../engine/ccbLeaseRenewal.js'
import type { TurnParams } from '../engine/engineAdapter.js'
import { registerRemoteDriverAdapter } from '../engine/registry.js'
import { RenewTurnLeaseError } from '../masterTurnLease.js'
import type { RemoteFinanceFactory } from '../remoteFinance.js'
import {
  __createNonRootRemoteLaneRuntimeForTests,
  createRemoteLaneRuntime,
  type RemoteLaneHooks,
  type RemoteLanePlacement,
} from '../remoteLaneRuntimeEntry.js'
import {
  RemoteEngineAdapter,
  remotePoolBackendOf,
  remoteV4ResumeId,
  type LaneToolHost,
  type RemotePoolBinding,
  type RemotePoolHostPort,
  type RemoteRelayedFrame,
} from '../remotePool/index.js'
import {
  startTurnLeaseRenewal,
  type RemoteLeaseRejectionDetail,
} from '../remotePool/remoteLeaseManager.js'
import { SessionManager } from '../sessionManager.js'

const SESSION_KEY = 'agent:main:webchat:dm:ocv5_1002_lane_rel'
const MODEL = 'antigravity-gemini-4-neon-remote'
const UPSTREAM_MODEL = 'gemini-4-neon-high'
const HEX64 = 'a'.repeat(64)
const DOCKER_ID = 'b'.repeat(64)
const NATIVE_SESSION_ID = 'native-agy-sess-1002'

function makeAuthorityKey() {
  const { publicKey, privateKey } = generateKeyPairSync('ed25519')
  const rawPub = (publicKey.export({ format: 'der', type: 'spki' }) as Buffer).subarray(-32)
  const keyringStr = encodeAuthorityKeyring(new Map([['k1', rawPub]]))
  const keyring = parseAuthorityKeyring(keyringStr)
  return { privateKey, keyring, keyringStr }
}

function makeBinding(overrides: Partial<RemotePoolBinding> = {}): Readonly<RemotePoolBinding> {
  return Object.freeze({
    version: REMOTE_DRIVER_PROTOCOL_VERSION,
    backendKind: REMOTE_DRIVER_BACKEND,
    operationId: randomUUID(),
    runId: randomUUID(),
    uid: '3',
    containerDbId: '7446',
    dockerId: DOCKER_ID,
    sessionKey: SESSION_KEY,
    canonicalModel: MODEL,
    upstreamModel: UPSTREAM_MODEL,
    driverId: 'antigravity',
    engineId: 'antigravity',
    authorityEngine: 'antigravity',
    driverVersion: '1.0.0',
    driverDigest: HEX64,
    coreDigest: HEX64,
    probeFingerprint: HEX64,
    manifestSha256: HEX64,
    generation: '1',
    profileId: 'default',
    authEpoch: 'epoch-1',
    capability: randomBytes(32).toString('hex'),
    expiresAt: Date.now() + 60 * 60_000,
    ...overrides,
  })
}

function signTurnTicket(
  privateKey: ReturnType<typeof generateKeyPairSync>['privateKey'],
  binding: Readonly<RemotePoolBinding>,
  turnKey: string,
): { authorityEnvelope: string; leaseEnvelope: string; authorityTurnId: string } {
  const now = Date.now()
  const authorityTurnId = randomUUID().replace(/-/g, '')
  const payload: ModelAuthorityPayload = {
    v: 1,
    keyId: 'k1',
    authorityTurnId,
    uid: Number(binding.uid),
    containerId: Number(binding.containerDbId),
    connectionChallenge: 'challenge-1002',
    engine: binding.authorityEngine,
    canonicalModel: binding.canonicalModel,
    billingRequestId: `req-${authorityTurnId}`,
    executionBackend: remotePoolBackendOf(binding),
    securityEpoch: 522,
    executionRevision: 'rev-1',
    executionDescriptor: {
      capabilityProfile: {},
      capabilitySchemaVersion: 1,
      contextWindow: 200_000,
      supportedEfforts: ['low', 'medium', 'high'],
      supportsVision: false,
    },
    issuedAt: now,
    expiresAt: now + 5 * 60_000,
  }
  const authoritySig = sign(null, authoritySigningInput(payload), privateKey)
  const authorityEnvelope = encodeAuthorityEnvelope(payload, authoritySig)

  const lease: TurnLease = {
    v: 1,
    keyId: 'k1',
    authorityTurnId,
    uid: Number(binding.uid),
    containerId: Number(binding.containerDbId),
    connectionChallenge: 'challenge-1002',
    canonicalModel: binding.canonicalModel,
    securityEpoch: 522,
    issuedAt: now,
    expiresAt: now + 50 * 60_000,
  }
  const leaseSig = sign(null, turnLeaseSigningInput(lease), privateKey)
  const leaseEnvelope = encodeTurnLeaseEnvelope(lease, leaseSig)
  void turnKey
  return { authorityEnvelope, leaseEnvelope, authorityTurnId }
}

interface FakeRelaySocketHandle {
  readonly socketPath: string
  readonly calls: string[]
  readonly stopCalls: number
  readonly close: () => Promise<void>
}

async function startFakeRelaySocketServer(opts: {
  sandboxDir: string
  binding: Readonly<RemotePoolBinding>
  onNewTurn?: (turnNo: number, release: () => void) => void | Promise<void>
  unlinkOnStop?: boolean
}): Promise<FakeRelaySocketHandle> {
  const socketPath = join(opts.sandboxDir, 'relay.sock')
  const calls: string[] = []
  let stopCount = 0
  let stopped = false
  let seq = 0
  let eventSeq = 0
  let turnNo = 0
  let currentTurnKey = ''
  let currentAuthorityTurnId = ''
  let pendingFrames: Array<{ seq: number; frame: RemoteRelayedFrame }> = []

  const pushFrame = (frame: RemoteRelayedFrame) => {
    pendingFrames.push({ seq: ++seq, frame })
  }

  const readBody = async (req: IncomingMessage): Promise<Record<string, unknown>> => {
    const chunks: Buffer[] = []
    for await (const chunk of req) chunks.push(Buffer.from(chunk))
    return JSON.parse(Buffer.concat(chunks).toString('utf8')) as Record<string, unknown>
  }

  const server = createServer((req: IncomingMessage, res: ServerResponse) => {
    void (async () => {
      const path = req.url ?? '/'
      calls.push(path)
      const body = await readBody(req)
      const send = (status: number, payload: Record<string, unknown>) => {
        res.writeHead(status, { 'content-type': 'application/json' })
        res.end(JSON.stringify(payload))
      }

      if (path === '/stop') {
        stopCount += 1
        stopped = true
        send(200, { ok: true, remoteStopped: true })
        if (opts.unlinkOnStop) {
          setImmediate(() => {
            server.close(() => {
              try {
                unlinkSync(socketPath)
              } catch {
                /* already removed */
              }
            })
          })
        }
        return
      }
      if (path === '/tool/stopped') {
        send(200, { ok: true })
        return
      }
      if (stopped) {
        send(403, { ok: false, error: 'REMOTE_RELAY_FENCED' })
        return
      }
      if (path === '/admit') {
        currentTurnKey = String(body.turnKey ?? '')
        currentAuthorityTurnId = `auth-${turnNo + 1}`
        send(200, { ok: true, ready: true, seq, nativeSessionId: NATIVE_SESSION_ID })
        return
      }
      if (path === '/renew') {
        send(200, { ok: true })
        return
      }
      if (path === '/tool/next') {
        send(200, { ok: true })
        return
      }
      if (path === '/poll') {
        const afterSeq = Number(body.afterSeq ?? 0)
        const frames = pendingFrames.filter((f) => f.seq > afterSeq)
        pendingFrames = frames
        send(200, { ok: true, frames })
        return
      }
      if (path === '/command') {
        const cmd = body.command as Record<string, unknown>
        if (cmd.kind === 'newTurn') {
          turnNo += 1
          const thisTurnNo = turnNo
          const thisTurnKey = currentTurnKey
          const thisAuthTurnId = String(cmd.commandId ?? currentAuthorityTurnId).replace(/^turn-/, '')
          send(200, { ok: true, dispatched: true })
          const finishTurn = () => {
            if (stopped) return
            const evSeq = ++eventSeq
            pushFrame({
              kind: 'security',
              event: {
                protocolVersion: REMOTE_DRIVER_PROTOCOL_VERSION,
                operationId: opts.binding.operationId,
                generation: opts.binding.generation,
                profileId: opts.binding.profileId,
                authEpoch: opts.binding.authEpoch,
                authorityTurnId: thisAuthTurnId,
                nativeSessionId: NATIVE_SESSION_ID,
                seq: evSeq,
                rawFrameRef: {
                  channel: 'native',
                  frameSeq: evSeq,
                  sha256: HEX64,
                },
                driverId: opts.binding.driverId,
                driverVersion: opts.binding.driverVersion,
                payload: { kind: 'textDelta', channel: 'answer', delta: `ok-turn-${thisTurnNo}` },
              },
            })
            const usagePolicy = {
              mode: 'per_turn' as const,
              semanticsId: 'antigravity-stream-json-v1',
              inputField: 'input_tokens',
              outputField: 'output_tokens',
              cacheReadField: 'cache_read_tokens',
              inputIncludesCacheRead: false,
              outputIncludesReasoning: false,
              allowCacheWrite: false,
            }
            const receipt = buildRemoteReceiptV4({
              engineId: opts.binding.engineId,
              driverId: opts.binding.driverId,
              driverVersion: opts.binding.driverVersion,
              driverDigest: opts.binding.driverDigest,
              uid: opts.binding.uid,
              containerDbId: opts.binding.containerDbId,
              dockerId: opts.binding.dockerId,
              operationId: opts.binding.operationId,
              runId: opts.binding.runId,
              sessionKey: opts.binding.sessionKey,
              canonicalModel: opts.binding.canonicalModel,
              upstreamModel: opts.binding.upstreamModel,
              profileId: opts.binding.profileId,
              authEpoch: opts.binding.authEpoch,
              authorityTurnId: thisAuthTurnId,
              turnKey: thisTurnKey,
              requestId: `req-${thisAuthTurnId}`,
              nativeSessionId: NATIVE_SESSION_ID,
              terminalId: `term-${thisTurnNo}`,
              policy: usagePolicy,
              countersBaseline: null,
              countersFinal: { input_tokens: 100, output_tokens: 20, cache_read_tokens: 0 },
              nativeStatus: 'success',
              rawEvidenceDigest: HEX64,
              provenance: {
                generation: opts.binding.generation,
                manifestHash: opts.binding.manifestSha256,
                coreDigest: opts.binding.coreDigest,
                probeFingerprint: opts.binding.probeFingerprint,
              },
            })
            pushFrame({
              kind: 'turn_settled',
              receipt,
              outcome: {
                state: 'proven',
                requestId: `req-${thisAuthTurnId}`,
              },
            })
          }
          if (opts.onNewTurn) {
            void opts.onNewTurn(thisTurnNo, finishTurn)
          } else {
            setTimeout(finishTurn, 10)
          }
          return
        }
        send(200, { ok: true })
        return
      }
      send(404, { ok: false, error: 'REMOTE_CONTROL_PATH_UNKNOWN' })
    })()
  })

  server.listen(socketPath)
  await once(server, 'listening')

  return {
    socketPath,
    calls,
    get stopCalls() {
      return stopCount
    },
    close: async () => {
      if (server.listening) {
        server.closeAllConnections?.()
        await new Promise<void>((resolve) => server.close(() => resolve()))
      }
    },
  }
}

function makeTurnParams(
  privateKey: ReturnType<typeof generateKeyPairSync>['privateKey'],
  binding: Readonly<RemotePoolBinding>,
  prompt: string,
): TurnParams {
  const turnKey = createHash('sha256').update(`${prompt}-${randomUUID()}`).digest('hex')
  const ticket = signTurnTicket(privateKey, binding, turnKey)
  return {
    input: prompt,
    requestId: `req-${ticket.authorityTurnId}`,
    turnKey,
    onEvent: () => {},
    toolUseIdToName: new Map(),
    sessionTotals: {
      turns: 0,
      totalCostUSD: 0,
    },
    modelAuthority: {
      authorityEnvelope: ticket.authorityEnvelope,
      leaseEnvelope: ticket.leaseEnvelope,
      executionDescriptor: {
        canonicalModel: binding.canonicalModel,
        executionBackend: remotePoolBackendOf(binding),
        contextWindow: 200_000,
        capabilityZero: false,
        supportsThinking: true,
        supportedEfforts: ['low', 'medium', 'high'],
        supportsVision: false,
      },
    },
  }
}

function makeDummyToolHost(onClose?: () => void): LaneToolHost {
  return {
    tools: async () => [
      {
        name: 'EchoTool',
        description: 'No-op test tool',
        inputSchema: { type: 'object', properties: {} },
      },
    ],
    execute: async () => ({ content: [{ type: 'text', text: 'ok' }], isError: false }),
    close: async () => {
      onClose?.()
    },
  }
}

describe('OCV5-1002 P0-1: remote lease renewal MODEL_CONFIG_CHANGED handling', () => {
  it('stops further renewal on MODEL_CONFIG_CHANGED without fencing the active turn, and preserves warm lane for Turn 2', async () => {
    const sandbox = mkdtempSync('/tmp/ocv5-1002-p01-')
    const { privateKey, keyring } = makeAuthorityKey()
    const binding = makeBinding()
    let releaseTurn1!: () => void
    let turn1Started!: () => void
    const turn1StartedP = new Promise<void>((r) => {
      turn1Started = r
    })
    const relay = await startFakeRelaySocketServer({
      sandboxDir: sandbox,
      binding,
      onNewTurn: (turnNo, release) => {
        if (turnNo === 1) {
          releaseTurn1 = release
          turn1Started()
        } else {
          setTimeout(release, 10)
        }
      },
    })

    let renewAttempts = 0
    let turn1RenewFired!: () => void
    const turn1RenewFiredP = new Promise<void>((r) => {
      turn1RenewFired = r
    })
    let currentTurnIndex = 1

    const adapter = new RemoteEngineAdapter(
      {
        peerId: 'peer-p01',
        sessionKey: SESSION_KEY,
        executionBackend: remotePoolBackendOf(binding),
        agentId: 'main',
        agentBaseDir: sandbox,
        model: MODEL,
        config: {} as OpenClaudeConfig,
      },
      {
        binding,
        socketPath: relay.socketPath,
        keyring,
        executionRoot: join(sandbox, 'exec'),
        hostFactory: () => makeDummyToolHost(),
        toolContextFactory: async () => ({
          profile: {} as never,
          env: { PATH: '/usr/bin:/bin' },
          platformPrompt: '',
          cleanup: () => {},
        }),
        leaseRenewAfterMs: 30,
        renewLease: async () => {
          renewAttempts += 1
          if (currentTurnIndex === 1) {
            turn1RenewFired()
            throw new RenewTurnLeaseError(409, 'MODEL_CONFIG_CHANGED')
          }
          const ticket = signTurnTicket(
            privateKey,
            binding,
            createHash('sha256').update('turn2-renew').digest('hex'),
          )
          return { lease: ticket.leaseEnvelope, expiresAt: Date.now() + 50 * 60_000 }
        },
      },
    )

    try {
      const renewalErrors: unknown[] = []
      const run1 = adapter.submitTurn({
        ...makeTurnParams(privateKey, binding, 'long-turn-1'),
        onEngineFailure: issue => { if (issue.stage === 'renew') renewalErrors.push(issue.error) },
      })
      await turn1StartedP
      await turn1RenewFiredP
      // Wait past another renewal interval to prove no retry loop or fence occurs.
      await new Promise((r) => setTimeout(r, 80))

      assert.equal(renewAttempts, 1, 'MODEL_CONFIG_CHANGED must stop rescheduling renewals on Turn 1')
      assert.equal(renewalErrors.length, 1)
      const first = renewalErrors[0]
      assert.ok(first instanceof RenewTurnLeaseError)
      assert.equal(first.code, 'MODEL_CONFIG_CHANGED')
      assert.equal(first.status, 409)
      assert.equal(adapter.fenceReason, undefined, 'MODEL_CONFIG_CHANGED must NOT fence active remote lane')
      assert.equal(relay.stopCalls, 0, 'MODEL_CONFIG_CHANGED must NOT call /stop on relay.sock')

      // Let Turn 1 finish cleanly.
      releaseTurn1()
      const summary1 = await run1.summary
      assert.ok(summary1, 'Turn 1 must settle with a valid summary')
      assert.equal(summary1.isError, false, 'Turn 1 must not be marked as error')
      assert.equal(summary1.assistantText, 'ok-turn-1')
      assert.equal(adapter.fenceReason, undefined)

      // Turn 2 on the same warm adapter/lane must also succeed cleanly.
      currentTurnIndex = 2
      const run2 = adapter.submitTurn(makeTurnParams(privateKey, binding, 'follow-up-turn-2'))
      const summary2 = await run2.summary
      assert.ok(summary2, 'Turn 2 must settle cleanly on the reused lane')
      assert.equal(summary2.isError, false)
      assert.equal(summary2.assistantText, 'ok-turn-2')
      assert.equal(relay.stopCalls, 0)
    } finally {
      await adapter.shutdown().catch(() => {})
      await relay.close()
      rmSync(sandbox, { recursive: true, force: true })
    }
  })

  it('OCV5-1388: startTurnLeaseRenewal updates local securityEpoch on renewal and retains structured 409 rejection details', async () => {
    const leaseHolder: {
      leaseEnvelope: string
      securityEpoch?: number
      lastRejection?: RemoteLeaseRejectionDetail
    } = { leaseEnvelope: 'lease-v1', securityEpoch: 575 }
    const renewedSeen: Array<{ lease: string; epoch?: number }> = []
    const failureSeen: unknown[] = []
    let call = 0
    let done!: () => void
    const doneP = new Promise<void>((r) => {
      done = r
    })

    const stop = startTurnLeaseRenewal({
      sessionKey: SESSION_KEY,
      turnKey: 'a'.repeat(64),
      leaseHolder,
      leaseRenewAfterMs: 10,
      isActive: () => true,
      renewLease: async () => {
        call += 1
        if (call === 1) {
          return { lease: 'lease-v2', expiresAt: Date.now() + 60_000, securityEpoch: 577 }
        }
        throw new RenewTurnLeaseError(409, 'MODEL_CONFIG_CHANGED', {
          reason: 'scoped_revalidation_disabled',
          fromEpoch: 575,
          currentEpoch: 578,
        })
      },
      renewOnRelay: async () => {},
      onRenewed: (nextLease, epoch) => {
        renewedSeen.push({ lease: nextLease, epoch })
      },
      onRenewalFailure: (err) => {
        failureSeen.push(err)
        done()
      },
      onFence: () => {
        assert.fail('MODEL_CONFIG_CHANGED must not fence active turn')
      },
    })

    const keepAlive = setTimeout(() => {}, 5_000)
    try {
      await doneP
      assert.deepEqual(renewedSeen, [{ lease: 'lease-v2', epoch: 577 }])
      assert.equal(leaseHolder.securityEpoch, 577)
      assert.equal(leaseHolder.leaseEnvelope, 'lease-v2')
      assert.deepEqual(leaseHolder.lastRejection, {
        code: 'MODEL_CONFIG_CHANGED',
        status: 409,
        reason: 'scoped_revalidation_disabled',
        fromEpoch: 575,
        currentEpoch: 578,
      })
      assert.equal(failureSeen.length, 1)
      const err = failureSeen[0]
      assert.ok(err instanceof RenewTurnLeaseError)
      assert.equal(err.reason, 'scoped_revalidation_disabled')
      assert.equal(err.fromEpoch, 575)
      assert.equal(err.currentEpoch, 578)
    } finally {
      clearTimeout(keepAlive)
      stop()
    }
  })

  for (const fencedCode of [...FENCED_TURN_LEASE_CODES, 'REMOTE_LEASE_REVOKED']) {
    it(`still fences and stops active remote turn on FENCED_TURN_LEASE_CODES entry ${fencedCode}`, async () => {
      const sandbox = mkdtempSync('/tmp/ocv5-1002-fence-')
      const { privateKey, keyring } = makeAuthorityKey()
      const binding = makeBinding()
      const relay = await startFakeRelaySocketServer({
        sandboxDir: sandbox,
        binding,
        onNewTurn: () => {
          // Hold turn open until lease renewal fences it.
        },
      })

      const adapter = new RemoteEngineAdapter(
        {
          peerId: 'peer-fence',
          sessionKey: SESSION_KEY,
          executionBackend: remotePoolBackendOf(binding),
          agentId: 'main',
          agentBaseDir: sandbox,
          model: MODEL,
          config: {} as OpenClaudeConfig,
        },
        {
          binding,
          socketPath: relay.socketPath,
          keyring,
          executionRoot: join(sandbox, 'exec'),
          hostFactory: () => makeDummyToolHost(),
          toolContextFactory: async () => ({
            profile: {} as never,
            env: { PATH: '/usr/bin:/bin' },
            platformPrompt: '',
            cleanup: () => {},
          }),
          leaseRenewAfterMs: 25,
          renewLease: async () => {
            throw new RenewTurnLeaseError(409, fencedCode)
          },
        },
      )

      const errors: Error[] = []
      adapter.on('error', (err: Error) => errors.push(err))

      try {
        const run = adapter.submitTurn(makeTurnParams(privateKey, binding, `fence-${fencedCode}`))
        run.submitted.catch(() => {})
        const summary = await run.summary
        assert.equal(summary, null, `${fencedCode} must terminate active turn without success summary`)
        assert.equal(adapter.fenceReason, fencedCode, `lane must be fenced with ${fencedCode}`)
        assert.ok(
          errors.some(
            (e) => e.message.includes(fencedCode) || e.message.includes('REMOTE_RELAY_FENCED'),
          ),
          `adapter must emit terminal error after fencing with ${fencedCode}`,
        )
        // Wait for the fire-and-forget stopLane() triggered by fence() to finish hitting /stop.
        await adapter.shutdown().catch(() => {})
        assert.ok(relay.stopCalls >= 1, `${fencedCode} must call /stop on relay.sock`)
      } finally {
        await adapter.shutdown().catch(() => {})
        await relay.close()
        rmSync(sandbox, { recursive: true, force: true })
      }
    })
  }
})

describe('OCV5-1002 P1-2: same-backend replacement local detach & host socket verification', () => {
  it('replaces RemoteEngineAdapter on projectId change with same (operationId, generation) without calling /stop or causing ENOENT', async () => {
    const sandbox = mkdtempSync('/tmp/ocv5-1002-p12-same-')
    const { privateKey, keyring } = makeAuthorityKey()
    const binding = makeBinding()
    const backend = remotePoolBackendOf(binding)
    const relay = await startFakeRelaySocketServer({
      sandboxDir: sandbox,
      binding,
      unlinkOnStop: true,
    })

    const closedHosts: number[] = []
    const createdAdapters: RemoteEngineAdapter[] = []
    let hostCounter = 0

    registerRemoteDriverAdapter((opts) => {
      const idx = ++hostCounter
      const adapter = new RemoteEngineAdapter(opts, {
        binding,
        socketPath: relay.socketPath,
        keyring,
        executionRoot: join(sandbox, `exec-${idx}`),
        hostFactory: () => makeDummyToolHost(() => closedHosts.push(idx)),
        toolContextFactory: async () => ({
          profile: {} as never,
          env: { PATH: '/usr/bin:/bin' },
          platformPrompt: `prompt-project-${String(opts.projectId ?? 'none')}`,
          cleanup: () => {},
        }),
      })
      createdAdapters.push(adapter)
      return adapter
    })

    const sm = new SessionManager({
      version: 1,
      gateway: { bind: '127.0.0.1', port: 0, accessToken: '' },
      auth: { mode: 'subscription', claudeCodePath: '' },
      sessions: { dbPath: '' },
      defaults: { model: MODEL },
    } as unknown as OpenClaudeConfig)
    const internals = sm as unknown as {
      _resumeMap: Map<string, string>
      _resumeMapProvider: Map<string, string>
      _saveResumeMap: () => void
    }
    internals._saveResumeMap = () => {}
    internals._resumeMap.clear()
    internals._resumeMapProvider.clear()

    const agent = { id: 'main', model: MODEL, cwd: sandbox } as AgentDef

    try {
      // Turn 1: created with projectId = null on (operationId, generation=1).
      const session1 = await sm.getOrCreate({
        sessionKey: SESSION_KEY,
        peerId: 'webmx6z8o7mt75vof',
        userId: '3',
        channel: 'webchat',
        agent,
        model: MODEL,
        projectId: null,
        executionAuthority: {
          source: 'bridge_signed',
          engine: 'antigravity',
          canonicalModel: MODEL,
          executionBackend: backend,
        },
      })
      const run1 = session1.runner.submitTurn(makeTurnParams(privateKey, binding, 'turn-1'))
      const sum1 = await run1.summary
      assert.ok(sum1 && !sum1.isError, 'Turn 1 must complete cleanly')
      assert.equal(session1.runner.nativeSessionId, remoteV4ResumeId(binding.operationId, NATIVE_SESSION_ID))
      internals._resumeMap.set(SESSION_KEY, session1.runner.nativeSessionId!)
      internals._resumeMapProvider.set(SESSION_KEY, 'antigravity')

      // Turn 2: project_id was bound via PATCH after Turn 1 started, while Master ensureLane
      // reused the exact same warm lane (same operationId + generation=1).
      const session2 = await sm.getOrCreate({
        sessionKey: SESSION_KEY,
        peerId: 'webmx6z8o7mt75vof',
        userId: '3',
        channel: 'webchat',
        agent,
        model: MODEL,
        projectId: 'e9d6eab8-fa32-426c-830f-1cb188949534',
        executionAuthority: {
          source: 'bridge_signed',
          engine: 'antigravity',
          canonicalModel: MODEL,
          executionBackend: backend,
        },
      })

      assert.equal(createdAdapters.length, 2, 'must construct replacement RemoteEngineAdapter')
      assert.deepEqual(closedHosts, [1], 'old adapter local tool host must be closed cleanly')
      assert.equal(relay.stopCalls, 0, 'same-backend replacement must NEVER send /stop to relay.sock')
      assert.equal(
        relay.calls.includes('/tool/stopped'),
        false,
        'same-backend replacement must NEVER send /tool/stopped to relay.sock',
      )
      assert.equal(existsSync(relay.socketPath), true, 'shared relay.sock must remain live on disk')

      // Defensive shutdown on old detached adapter must remain a no-op and never touch relay.sock.
      await createdAdapters[0]!.shutdown()
      assert.equal(relay.stopCalls, 0, 'defensive shutdown on detached adapter must never call /stop')

      // Turn 2 on replacement adapter connects to the SAME live relay.sock and completes cleanly!
      const run2 = session2.runner.submitTurn(makeTurnParams(privateKey, binding, 'turn-2-after-project-bind'))
      const sum2 = await run2.summary
      assert.ok(sum2 && !sum2.isError, 'Turn 2 must succeed on the shared relay.sock without ENOENT')
      assert.equal(sum2.assistantText, 'ok-turn-2')
      assert.equal(relay.stopCalls, 0)
    } finally {
      registerRemoteDriverAdapter((opts) => new RemoteEngineAdapter(opts))
      for (const a of createdAdapters) {
        await a.shutdown().catch(() => {})
      }
      await relay.close()
      rmSync(sandbox, { recursive: true, force: true })
    }
  })

  it('detachForSameBackendReplacement fails closed when backend differs (operationId/generation/profileId)', async () => {
    const { keyring } = makeAuthorityKey()
    const binding = makeBinding({ generation: '1' })
    const gen1 = remotePoolBackendOf(binding)
    const relayCalls: string[] = []
    const adapter = new RemoteEngineAdapter(
      {
        peerId: 'peer-guard',
        sessionKey: SESSION_KEY,
        executionBackend: gen1,
        agentId: 'main',
        agentBaseDir: process.cwd(),
        model: MODEL,
        config: {} as OpenClaudeConfig,
      },
      {
        binding,
        keyring,
        call: async (path) => {
          relayCalls.push(path)
          return { ok: true }
        },
      },
    )

    const gen2: RemoteDriverExecutionBackend = { ...gen1, generation: '2' }
    const otherOp: RemoteDriverExecutionBackend = { ...gen1, operationId: randomUUID() }
    const otherProfile: RemoteDriverExecutionBackend = { ...gen1, profileId: 'other-profile' }

    await assert.rejects(() => adapter.detachForSameBackendReplacement(gen2), /REMOTE_DETACH_SCOPE_INVALID/)
    await assert.rejects(() => adapter.detachForSameBackendReplacement(otherOp), /REMOTE_DETACH_SCOPE_INVALID/)
    await assert.rejects(() => adapter.detachForSameBackendReplacement(otherProfile), /REMOTE_DETACH_SCOPE_INVALID/)
    assert.deepEqual(relayCalls, [], 'rejected detach must not touch relay.sock')

    // Valid exact-match backend detaches cleanly without touching relay.sock.
    await adapter.detachForSameBackendReplacement(gen1)
    assert.deepEqual(relayCalls, [])
    await adapter.shutdown()
    assert.deepEqual(relayCalls, [], 'post-detach shutdown must remain a no-op')
  })

  it('host RemoteLaneRuntime.ensureLane rebuilds a fresh generation when relay.sock is missing on disk', async () => {
    const baseRoot = mkdtempSync('/tmp/oc-1002-')
    const { keyringStr } = makeAuthorityKey()
    const fixedOpId = randomUUID()
    let generationSeq = 0
    const placedGenerations: string[] = []
    const ENV = { OC_SELFHOST_CC5_T1555U_ENABLED: '1', OC_SELFHOST_CC5_T1555U_TEST_UID: '912' }
    const HOST_MODEL = 'claude-opus-5-5-remote'

    const financeFactory: RemoteFinanceFactory = () => ({
      async admit() {
        throw new Error('legacy unused')
      },
      async admitV4() {
        return {
          requestId: 'req-host-sock',
          async beforeHostStart() {},
          async beforeDispatch() {},
          async bindNativeThread() {
            return null
          },
          async terminal() {
            return { state: 'proven', requestId: 'req-host-sock' }
          },
          async abandonUndispatched() {
            return { state: 'proven', requestId: 'req-host-sock' }
          },
          async stop() {},
        }
      },
    })

    const hooks: RemoteLaneHooks = {
      async place(req): Promise<RemoteLanePlacement> {
        generationSeq += 1
        const generation = String(generationSeq)
        placedGenerations.push(generation)
        const upstreamModel = req.canonicalModel.replace(/-remote$/, '')
        const manifest = Object.freeze({
          version: REMOTE_DRIVER_PROTOCOL_VERSION,
          driverId: 'cc',
          engineId: 'ccb',
          authorityEngine: 'ccb' as const,
          driverVersion: '1.0.0',
          driverDigest: HEX64,
          coreDigest: HEX64,
          probeFingerprint: HEX64,
          root: `/home/box/oc-remotedrv-cc-${fixedOpId.replace(/-/g, '').slice(0, 24)}-g${generation}`,
          operationId: fixedOpId,
          runId: randomUUID(),
          generation,
          profileId: '11111111-1111-4111-8111-111111111111',
          authEpoch: 'epoch-1',
          model: upstreamModel,
          nativeSessionId: null,
          homePath: '/home/box/.claude',
        })
        const binding: Readonly<RemotePoolBinding> = Object.freeze({
          version: REMOTE_DRIVER_PROTOCOL_VERSION,
          backendKind: REMOTE_DRIVER_BACKEND,
          canonicalModel: req.canonicalModel,
          upstreamModel,
          driverId: 'cc',
          engineId: 'ccb',
          authorityEngine: 'ccb',
          driverVersion: '1.0.0',
          driverDigest: HEX64,
          coreDigest: HEX64,
          probeFingerprint: HEX64,
          sessionKey: req.sessionKey,
          uid: '912',
          containerDbId: req.containerDbId,
          dockerId: req.dockerId,
          operationId: fixedOpId,
          runId: manifest.runId,
          generation,
          profileId: manifest.profileId,
          authEpoch: manifest.authEpoch,
          manifestSha256: remoteCanonicalSha256(manifest),
          capability: randomBytes(32).toString('hex'),
          expiresAt: Date.now() + 60 * 60_000,
        })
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
        return {
          operationId: fixedOpId,
          runId: manifest.runId,
          generation,
          profileId: manifest.profileId,
          taskRoot: manifest.root,
          provisionPacket: Buffer.alloc(0),
          target: sshTarget,
          v4: {
            binding,
            sshTarget,
            spec: Object.freeze({
              controllerPath: '/unused/controller',
              controllerSha256: '0'.repeat(64),
              manifest,
              driverContext: {},
              verifiedProbe: Object.freeze({
                schemaVersion: REMOTE_DRIVER_PROTOCOL_VERSION,
                engineId: binding.engineId,
                driverId: binding.driverId,
                driverVersion: binding.driverVersion,
                source: 'antigravity:probe',
                freshness: 'cli-observed' as const,
                authPresent: true,
                accountObserved: true,
                cliVersion: '1.0.0',
                cliSha256: HEX64,
                models: Object.freeze([
                  {
                    upstreamModelId: binding.upstreamModel,
                    displayName: binding.upstreamModel,
                    supportedEfforts: ['low', 'medium', 'high'],
                    defaultEffort: 'high',
                    supportsAdaptiveThinking: true,
                    supportsVision: false,
                  },
                ]),
                rawResponseSha256: HEX64,
                observedAt: '2026-12-03T00:00:00.000Z',
              }),
            }),
          },
        }
      },
      async onState() {},
      async onNativeThread() {},
      async onRemoteStart() {},
    }

    const factory =
      process.getuid?.() === 0 ? createRemoteLaneRuntime : __createNonRootRemoteLaneRuntimeForTests
    const runtime = factory({
      selfhost: true,
      env: ENV,
      financeFactory,
      hooks,
      configuration: () => ({
        baseRoot,
        controllerPath: '/unused/controller',
        admitReservationMs: 1_000,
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

    try {
      const prepared = (await runtime.prepare({
        uid: 912,
        containerDbId: '91',
        local: true,
        publicKeyring: keyringStr,
      }))!
      await runtime.bindCreated(prepared, DOCKER_ID)
      await runtime.activate(prepared, DOCKER_ID)

      const req = {
        uid: 912,
        containerDbId: '91',
        sessionKey: SESSION_KEY,
        canonicalModel: HOST_MODEL,
      }

      const b1 = await runtime.ensureLane(req)
      assert.equal(b1.kind, REMOTE_DRIVER_BACKEND)
      assert.equal(b1.generation, '1')
      const sockPath = join(prepared.mountSource, fixedOpId, 'relay.sock')
      assert.equal(existsSync(sockPath), true, 'gen-1 relay.sock must exist after ensureLane')

      // Normal warm reuse returns gen-1 without placing a new generation.
      const b1Reuse = await runtime.ensureLane(req)
      assert.equal(b1Reuse.kind, REMOTE_DRIVER_BACKEND)
      assert.equal(b1Reuse.generation, '1')
      assert.deepEqual(placedGenerations, ['1'])

      // Simulate relay.sock vanishing on disk (e.g. external cleanup / unlink race).
      unlinkSync(sockPath)
      assert.equal(existsSync(sockPath), false)

      // Next ensureLane MUST NOT return broken gen-1; it must tear down and rebuild gen-2!
      const b2 = await runtime.ensureLane(req)
      assert.equal(b2.kind, REMOTE_DRIVER_BACKEND)
      assert.equal(b2.generation, '2', 'missing relay.sock must trigger fresh generation rebuild')
      assert.equal(existsSync(sockPath), true, 'gen-2 relay.sock must be listening on disk')
      assert.deepEqual(placedGenerations, ['1', '2'])

      // Concurrent releaseSessionIfIdle immediately after ensureLane must see admitReservationUntil
      // and return 'busy' rather than deleting the freshly published relay.sock.
      const idleRelease = await runtime.releaseSessionIfIdle!(SESSION_KEY, { operationId: fixedOpId })
      assert.equal(idleRelease.status, 'busy', 'freshly ensured lane must be protected by admitReservationUntil')
      assert.equal(existsSync(sockPath), true, 'relay.sock must remain intact')

      await runtime.release('91', DOCKER_ID)
    } finally {
      rmSync(baseRoot, { recursive: true, force: true })
    }
  })

  async function withCapabilityLane(run: (
    runtime: import('../remoteLaneRuntimeEntry.js').RemoteLaneRuntimePort,
    placedGenerations: string[],
    AGY_MODEL: string,
  ) => Promise<void>) {
    const baseRoot = mkdtempSync('/tmp/oc-1009-')
    const { keyringStr } = makeAuthorityKey()
    const fixedOpId = randomUUID()
    let generationSeq = 0
    const placedGenerations: string[] = []
    const ENV = { OC_SELFHOST_CC5_T1555U_ENABLED: '1', OC_SELFHOST_CC5_T1555U_TEST_UID: '913' }
    const AGY_MODEL = 'antigravity-gemini-4-neon-remote'
    const AGY_UPSTREAM = 'gemini-4-neon-high'

    const financeFactory: RemoteFinanceFactory = () => ({
      async admit() {
        throw new Error('legacy unused')
      },
      async admitV4() {
        return {
          requestId: 'req-cap-reuse',
          async beforeHostStart() {},
          async beforeDispatch() {},
          async bindNativeThread() {
            return null
          },
          async terminal() {
            return { state: 'proven', requestId: 'req-cap-reuse' }
          },
          async abandonUndispatched() {
            return { state: 'proven', requestId: 'req-cap-reuse' }
          },
          async stop() {},
        }
      },
    })

    const hooks: RemoteLaneHooks = {
      async place(req): Promise<RemoteLanePlacement> {
        generationSeq += 1
        const generation = String(generationSeq)
        placedGenerations.push(generation)
        const manifest = Object.freeze({
          version: REMOTE_DRIVER_PROTOCOL_VERSION,
          driverId: 'antigravity',
          engineId: 'antigravity',
          authorityEngine: 'antigravity' as const,
          driverVersion: '1.0.0',
          driverDigest: HEX64,
          coreDigest: HEX64,
          probeFingerprint: HEX64,
          root: `/home/box/oc-remotedrv-antigravity-${fixedOpId.replace(/-/g, '').slice(0, 24)}-g${generation}`,
          operationId: fixedOpId,
          runId: randomUUID(),
          generation,
          profileId: '22222222-2222-4222-8222-222222222222',
          authEpoch: 'epoch-1',
          model: AGY_UPSTREAM,
          nativeSessionId: null,
          homePath: '/home/box/.gemini',
        })
        const binding: Readonly<RemotePoolBinding> = Object.freeze({
          version: REMOTE_DRIVER_PROTOCOL_VERSION,
          backendKind: REMOTE_DRIVER_BACKEND,
          canonicalModel: req.canonicalModel,
          upstreamModel: AGY_UPSTREAM,
          driverId: 'antigravity',
          engineId: 'antigravity',
          authorityEngine: 'antigravity',
          driverVersion: '1.0.0',
          driverDigest: HEX64,
          coreDigest: HEX64,
          probeFingerprint: HEX64,
          sessionKey: req.sessionKey,
          uid: '913',
          containerDbId: req.containerDbId,
          dockerId: req.dockerId,
          operationId: fixedOpId,
          runId: manifest.runId,
          generation,
          profileId: manifest.profileId,
          authEpoch: manifest.authEpoch,
          manifestSha256: remoteCanonicalSha256(manifest),
          capability: randomBytes(32).toString('hex'),
          expiresAt: Date.now() + 60 * 60_000,
        })
        const sshTarget = Object.freeze({
          host: 'node.example',
          port: 22,
          user: 'box',
          keyPath: '/unused',
          knownHostsPath: '/unused',
          controllerSha256: '0'.repeat(64),
          taskRootPrefix: '/home/box/oc-remotedrv-',
          upstreamModel: AGY_UPSTREAM,
        })
        return {
          operationId: fixedOpId,
          runId: manifest.runId,
          generation,
          profileId: manifest.profileId,
          taskRoot: manifest.root,
          provisionPacket: Buffer.alloc(0),
          target: sshTarget,
          v4: {
            binding,
            sshTarget,
            spec: Object.freeze({
              controllerPath: '/unused/controller',
              controllerSha256: '0'.repeat(64),
              manifest,
              driverContext: {},
              verifiedProbe: Object.freeze({
                schemaVersion: REMOTE_DRIVER_PROTOCOL_VERSION,
                engineId: binding.engineId,
                driverId: binding.driverId,
                driverVersion: binding.driverVersion,
                source: 'antigravity-cli:models',
                freshness: 'cli-observed' as const,
                authPresent: true,
                accountObserved: true,
                cliVersion: '1.5.23',
                cliSha256: HEX64,
                models: Object.freeze([
                  {
                    upstreamModelId: AGY_UPSTREAM,
                    displayName: 'Gemini 4 Neon High',
                    supportedEfforts: ['low', 'medium', 'high', 'xhigh'],
                    defaultEffort: 'high',
                    supportsAdaptiveThinking: true,
                    supportsVision: false,
                  },
                ]),
                rawResponseSha256: HEX64,
                observedAt: '2026-12-03T00:00:00.000Z',
              }),
            }),
          },
        }
      },
      async onState() {},
      async onNativeThread() {},
      async onRemoteStart() {},
    }

    const factory =
      process.getuid?.() === 0 ? createRemoteLaneRuntime : __createNonRootRemoteLaneRuntimeForTests
    const runtime = factory({
      selfhost: true,
      env: ENV,
      financeFactory,
      hooks,
      configuration: () => ({
        baseRoot,
        controllerPath: '/unused/controller',
        admitReservationMs: 1_000,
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

    try {
      const prepared = (await runtime.prepare({
        uid: 913,
        containerDbId: '92',
        local: true,
        publicKeyring: keyringStr,
      }))!
      await runtime.bindCreated(prepared, DOCKER_ID)
      await runtime.activate(prepared, DOCKER_ID)

      await run(runtime, placedGenerations, AGY_MODEL)
    } finally {
      await runtime.release('92', DOCKER_ID)
      rmSync(baseRoot, { recursive: true, force: true })
    }
  }

  it('OCV5-1264: solo and swarm switch generations before dispatch while busy lanes stay fenced', async () => {
    await withCapabilityLane(async (runtime, placed, canonicalModel) => {
      const base = {
        uid: 913, containerDbId: '92', sessionKey: SESSION_KEY, canonicalModel, engine: 'antigravity',
      } as const
      const swarm = { ...base, requiredCapabilities: { needsSwarm: true } }
      const select = async (request: Parameters<typeof runtime.ensureLane>[0]) => {
        const backend = await runtime.ensureLane(request)
        assert.equal(backend.kind, REMOTE_DRIVER_BACKEND)
        return backend
      }
      const solo = await select(base)
      // The initial reservation must not be stolen, even by a valid mode change.
      await assert.rejects(runtime.ensureLane(swarm), /REMOTE_POOL_DRAINING_RETRY_LATER/)
      assert.deepEqual(placed, ['1'])
      const owner = (runtime as unknown as {
        chats: Map<string, { lane: import('../remotePool/laneRuntimeTypes.js').ActiveLane }>
      }).chats.get(SESSION_KEY)!
      owner.lane.admitReservationUntil = 0
      owner.lane.activeControlRequests++
      await assert.rejects(runtime.ensureLane(swarm), /REMOTE_POOL_DRAINING_RETRY_LATER/)
      owner.lane.activeControlRequests--
      const coordinator = await select(swarm)
      assert.equal(coordinator.operationId, solo.operationId)
      assert.equal(coordinator.generation, '2')
      assert.equal((await select(swarm)).generation, '2')
      owner.lane.admitReservationUntil = 0
      assert.equal((await select({ ...base, preheatOnly: true })).generation, '2')
      assert.equal((await select(base)).generation, '3')
      assert.deepEqual(placed, ['1', '2', '3'])
    })
  })

  it('host RemoteLaneRuntime.ensureLane reuses live lane across probed reasoningEffort changes (high -> xhigh) and fails closed on unsupported needsVision', async () => {
    await withCapabilityLane(async (runtime, placedGenerations, AGY_MODEL) => {
      // Turn 1: high effort -> places generation 1.
      const b1 = await runtime.ensureLane({
        uid: 913,
        containerDbId: '92',
        sessionKey: SESSION_KEY,
        canonicalModel: AGY_MODEL,
        engine: 'antigravity',
        requiredCapabilities: { reasoningEffort: 'high', needsSwarm: true },
      })
      assert.equal(b1.kind, REMOTE_DRIVER_BACKEND)
      assert.equal(b1.generation, '1')
      assert.deepEqual(placedGenerations, ['1'])

      // Turn 2: effort changes high -> xhigh (supported by verifiedProbe) -> MUST reuse generation 1!
      const b2 = await runtime.ensureLane({
        uid: 913,
        containerDbId: '92',
        sessionKey: SESSION_KEY,
        canonicalModel: AGY_MODEL,
        engine: 'antigravity',
        requiredCapabilities: { reasoningEffort: 'xhigh', needsSwarm: true },
      })
      assert.equal(b2.kind, REMOTE_DRIVER_BACKEND)
      assert.equal(b2.generation, '1', 'supported effort change must reuse existing live lane without bumping generation')
      assert.equal(b2.operationId, b1.operationId)
      assert.deepEqual(placedGenerations, ['1'])

      // Turn 3: unsupported capability (needsVision=true while probe reports supportsVision=false) -> MUST fail closed and re-place!
      const b3 = await runtime.ensureLane({
        uid: 913,
        containerDbId: '92',
        sessionKey: SESSION_KEY,
        canonicalModel: AGY_MODEL,
        engine: 'antigravity',
        requiredCapabilities: { reasoningEffort: 'xhigh', needsSwarm: true, needsVision: true },
      })
      assert.equal(b3.kind, REMOTE_DRIVER_BACKEND)
      assert.equal(b3.generation, '2', 'unsupported needsVision must NOT reuse non-vision lane')
      assert.deepEqual(placedGenerations, ['1', '2'])

    })
  })
})
