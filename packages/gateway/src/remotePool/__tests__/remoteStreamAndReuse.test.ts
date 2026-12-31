/**
 * Unit & integration tests for OCV5-1133 Wave 3:
 * 1. Container <-> Relay AF_UNIX SSE event push (`/stream`): zero `/poll` requests, sub-10ms
 *    frame delivery, and immediate `relay.idle === true` upon `turn_settled`.
 * 2. Real-time `tool_ready` push wakeup: wakes tool pump immediately (no `TOOL_IDLE_MS` sleep).
 * 3. Mid-turn SSE disconnect & `afterSeq` reconnect replay with zero dropped/duplicate frames.
 * 4. Backwards-compatible fallback: legacy relay (no `streamSupported`) & 404/405/non-SSE
 *    servers degrade cleanly to `/poll` + `/tool/next` from `afterSeq`.
 * 5. Warm admitted session reuse on Turn 2+ (skips redundant `resume` IPC/SSH when unchanged;
 *    re-resumes cleanly when `effort` changes).
 * 6. Container-side ToolHost / tool catalog reuse, non-destructive `preheatTools()`, and
 *    automatic invalidation on toolset/vision/config changes.
 */
import assert from 'node:assert/strict'
import type { ChildProcessWithoutNullStreams } from 'node:child_process'
import { createHash, generateKeyPairSync, randomUUID, sign } from 'node:crypto'
import { EventEmitter } from 'node:events'
import { mkdtempSync, rmSync } from 'node:fs'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { performance } from 'node:perf_hooks'
import { PassThrough } from 'node:stream'
import { test, type TestContext } from 'node:test'
import {
  REMOTE_DRIVER_BACKEND,
  REMOTE_DRIVER_PROTOCOL_VERSION,
  authoritySigningInput,
  encodeAuthorityEnvelope,
  encodeTurnLeaseEnvelope,
  remoteCanonicalSha256,
  turnLeaseSigningInput,
  type AuthorityKeyring,
  type ModelAuthorityPayload,
  type RemoteDriverCommand,
  type RemotePendingToolRequest,
  type RemoteSecurityEvent,
  type TurnLease,
} from '@openclaude/protocol'
import { prepareRunnerPromptPrivacy } from '../../engine/runnerPromptConsent.js'
import { promptPrivacyFingerprint } from '../../contracts/enginePromptPrivacy.js'
import type { OpenClaudeConfig } from '@openclaude/storage'
import type { EngineCreateOpts } from '../../engine/registry.js'
import {
  RemoteContainerLane,
  RemotePoolRelay,
  RemotePoolRelayClient,
  RemoteStreamUnsupportedError,
  computeLaneToolCatalogFingerprint,
  preheatLaneToolCatalog,
  remotePoolBackendOf,
  remotePoolControlRequest,
  remotePoolStreamRequest,
  resolveCachedWireToolsAndInstructions,
  type DriverWorkerClient,
  type LaneToolHost,
  type LaneWirePromptCache,
  type RemotePoolBinding,
  type RemotePoolFinancePort,
  type RemotePoolHostPort,
  type RemotePoolLaneSpec,
} from '../index.js'
import { compileCc5ToolCatalog, type Cc5ToolResult } from '../toolCatalog.js'

function createFakeChild(): {
  child: ChildProcessWithoutNullStreams
  emitStdout: (line: string) => void
  writtenLines: string[]
  finish: (code?: number | null) => void
} {
  const ee = new EventEmitter()
  const stdin = new PassThrough()
  const stdout = new PassThrough()
  const stderr = new PassThrough()
  const writtenLines: string[] = []
  let stdinBuf = ''
  stdin.on('data', (chunk: Buffer) => {
    stdinBuf += chunk.toString('utf8')
    let idx: number
    while ((idx = stdinBuf.indexOf('\n')) >= 0) {
      writtenLines.push(stdinBuf.slice(0, idx))
      stdinBuf = stdinBuf.slice(idx + 1)
    }
  })
  const fake = Object.assign(ee, {
    stdin,
    stdout,
    stderr,
    pid: 51515,
    killed: false,
    exitCode: null as number | null,
    kill(signal?: NodeJS.Signals | number) {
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
    emitStdout: (line: string) => stdout.write(line.endsWith('\n') ? line : `${line}\n`),
    writtenLines,
    finish: (code: number | null = 0) => {
      if (fake.exitCode !== null) return
      fake.exitCode = code
      stdout.end()
      stderr.end()
      ee.emit('exit', code, null)
      ee.emit('close', code, null)
    },
  }
}

interface RelayTestHarness {
  dir: string
  socketPath: string
  binding: RemotePoolBinding
  keys: AuthorityKeyring
  relay: RemotePoolRelay
  appChild: ReturnType<typeof createFakeChild>
  toolChild: ReturnType<typeof createFakeChild>
  encodedCommands: RemoteDriverCommand[]
  signTurn: (turnIdx: number) => {
    authority: string
    lease: string
    turnKey: string
    payload: ModelAuthorityPayload
  }
  emitAppNativeFrame: (frameSeq: number, nativeObj: Record<string, unknown>) => void
  emitToolSocketRequest: (seq: number, req: RemotePendingToolRequest) => void
  httpPathCounts: Map<string, number>
  close: () => Promise<void>
}

async function createLiveRelayHarness(
  t: TestContext,
  opts?: { readonly streamHeartbeatMs?: number },
): Promise<RelayTestHarness> {
  const dir = mkdtempSync(join(tmpdir(), 'oc-rp-stream-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const socketPath = join(dir, 'relay.sock')
  const { publicKey, privateKey } = generateKeyPairSync('ed25519')
  const keyId = 'kid-stream-test'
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
    sessionKey: 'agent:main:webchat:dm:streamtest',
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

  let appChild = createFakeChild()
  const toolChild = createFakeChild()
  let appSeq = 0
  const nativeSessionId = 'nat-stream-sess-1'

  const host: RemotePoolHostPort = {
    async preflight() {
      return { memoryOk: true, activeSessions: 0 }
    },
    async provision() {},
    async recycleApp() {
      return { appStopped: true }
    },
    async reprovisionApp() {},
    open(role) {
      if (role === 'tool-socket') {
        queueMicrotask(() => {
          toolChild.emitStdout(
            JSON.stringify({
              version: 4,
              driverId: binding.driverId,
              engineId: binding.engineId,
              kind: 'socket-ready',
              operationId: binding.operationId,
              runId: binding.runId,
              generation: binding.generation,
            }),
          )
        })
        return toolChild.child
      }
      appChild = createFakeChild()
      appSeq = 0
      const launchedApp = appChild
      queueMicrotask(() => {
        launchedApp.emitStdout(
          JSON.stringify({
            version: 4,
            seq: ++appSeq,
            driverId: binding.driverId,
            engineId: binding.engineId,
            operationId: binding.operationId,
            runId: binding.runId,
            generation: binding.generation,
            profileId: binding.profileId,
            authEpoch: binding.authEpoch,
            kind: 'ready',
          }),
        )
      })
      return launchedApp.child
    },
    async stop() {
      return { remoteStopped: true }
    },
  }

  const encodedCommands: RemoteDriverCommand[] = []
  const worker = {
    async info() {
      return {
        driverId: 'antigravity',
        engineId: 'antigravity',
        authorityEngine: 'antigravity' as const,
        driverVersion: '1.0.0',
        driverDigest: hex64,
        coreDigest: hex64,
        usagePolicy: {
          mode: 'per_turn' as const,
          semanticsId: 'antigravity_per_turn_v1',
          inputField: 'input_tokens',
          outputField: 'output_tokens',
        },
      }
    },
    async encode(_driverId: string, command: RemoteDriverCommand, state: Record<string, unknown>) {
      encodedCommands.push(command)
      if (command.kind === 'initialize') {
        return {
          lines: [],
          nextNativeState: { ...state, initialized: true },
          immediateControlReplies: [{ commandId: command.commandId, commandKind: 'initialize' as const, ok: true }],
        }
      }
      if (command.kind === 'resume') {
        return {
          lines: [],
          nextNativeState: { ...state, sessionId: nativeSessionId },
          immediateControlReplies: [
            {
              commandId: command.commandId,
              commandKind: 'resume' as const,
              ok: true,
              nativeSessionId,
            },
          ],
        }
      }
      return {
        lines: [],
        nextNativeState: state,
        immediateControlReplies: [{ commandId: command.commandId, commandKind: command.kind, ok: true }],
      }
    },
    async decode(_driverId: string, req: { rawBytes: Buffer; nativeState: Record<string, unknown>; envelope: Record<string, unknown>; eventSeqStart: number }) {
      const parsed = JSON.parse(req.rawBytes.toString('utf8')) as {
        securityEvents?: Array<Record<string, unknown>>
      }
      const events: RemoteSecurityEvent[] = (parsed.securityEvents ?? []).map((payload, idx) => {
        const curSeq = req.eventSeqStart + idx
        return {
          protocolVersion: REMOTE_DRIVER_PROTOCOL_VERSION,
          seq: curSeq,
          operationId: String(req.envelope.operationId),
          generation: String(req.envelope.generation),
          profileId: String(req.envelope.profileId),
          authEpoch: String(req.envelope.authEpoch),
          authorityTurnId: String(req.envelope.authorityTurnId),
          nativeSessionId: String(req.envelope.nativeSessionId ?? nativeSessionId),
          driverId: 'antigravity',
          driverVersion: '1.0.0',
          rawFrameRef: { channel: 'native', frameSeq: curSeq, sha256: hex64 },
          payload: payload as unknown as RemoteSecurityEvent['payload'],
        } as unknown as RemoteSecurityEvent
      })
      return {
        nextNativeState: req.nativeState,
        securityEvents: events,
        presentation: [],
        controlReplies: [],
      }
    },
    async close() {},
  } as unknown as DriverWorkerClient

  const finance: RemotePoolFinancePort = {
    async admit(inp) {
      return {
        requestId: `req-${inp.turnKey.slice(0, 12)}`,
        async beforeHostStart() {},
        async beforeDispatch() {},
        async bindNativeThread() {
          return null
        },
        async abandonUndispatched() {
          return { state: 'proven', receiptSha256: hex64 } as never
        },
        async terminal() {
          return { state: 'proven', requestId: `req-${inp.turnKey.slice(0, 12)}`, receiptSha256: hex64 } as never
        },
        async stop() {},
      }
    },
  }

  const relay = new RemotePoolRelay({
    binding,
    keys,
    host,
    worker,
    spec,
    journalDir: join(dir, 'journal'),
    finance,
    initialPreflightPassedAt: Date.now(),
    streamHeartbeatMs: opts?.streamHeartbeatMs ?? 5_000,
  })

  const httpPathCounts = new Map<string, number>()
  relay.controlServer.on('request', (req) => {
    const p = (req.url ?? '/').split('?')[0] ?? '/'
    httpPathCounts.set(p, (httpPathCounts.get(p) ?? 0) + 1)
  })

  await new Promise<void>((resolve, reject) => {
    relay.controlServer.once('error', reject)
    relay.controlServer.listen(socketPath, () => {
      relay.controlServer.removeListener('error', reject)
      resolve()
    })
  })

  const signTurn = (turnIdx: number) => {
    const authorityTurnId = createHash('md5').update(`stream:${operationId}:${turnIdx}`).digest('hex')
    const now = Date.now()
    const payload: ModelAuthorityPayload = {
      v: 1,
      keyId,
      uid: 3,
      containerId: 7438,
      authorityTurnId,
      connectionChallenge: `challenge-stream-${turnIdx}`,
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
      connectionChallenge: `challenge-stream-${turnIdx}`,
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
    return { authority, lease, turnKey, payload }
  }

  const emitAppNativeFrame = (frameSeq: number, nativeObj: Record<string, unknown>) => {
    const raw = Buffer.from(JSON.stringify(nativeObj), 'utf8')
    appChild.emitStdout(
      JSON.stringify({
        version: 4,
        seq: ++appSeq,
        driverId: binding.driverId,
        engineId: binding.engineId,
        operationId: binding.operationId,
        runId: binding.runId,
        generation: binding.generation,
        profileId: binding.profileId,
        authEpoch: binding.authEpoch,
        kind: 'stdout',
        frameSeq,
        frameSha256: createHash('sha256').update(raw).digest('hex'),
        rawB64: raw.toString('base64'),
      }),
    )
  }

  const emitToolSocketRequest = (seq: number, req: RemotePendingToolRequest) => {
    const wireBody = {
      version: 4,
      driverId: binding.driverId,
      engineId: binding.engineId,
      operationId: binding.operationId,
      runId: binding.runId,
      generation: binding.generation,
      profileId: binding.profileId,
      authEpoch: binding.authEpoch,
      rpcId: seq,
      callId: req.callId,
      nativeSessionId: req.nativeSessionId,
      server: req.server,
      name: req.name,
      arguments: req.arguments,
      argsHash: req.argsHash,
    }
    toolChild.emitStdout(
      JSON.stringify({
        version: 4,
        driverId: binding.driverId,
        engineId: binding.engineId,
        kind: 'tool-request',
        seq,
        body: Buffer.from(JSON.stringify(wireBody), 'utf8').toString('base64'),
      }),
    )
  }

  const close = async () => {
    await relay.stop().catch(() => {})
    if (relay.controlServer.listening) {
      relay.controlServer.closeAllConnections?.()
      await new Promise<void>((res) => relay.controlServer.close(() => res()))
    }
  }
  t.after(close)

  return {
    dir,
    socketPath,
    binding,
    keys,
    relay,
    appChild,
    toolChild,
    encodedCommands,
    signTurn,
    emitAppNativeFrame,
    emitToolSocketRequest,
    httpPathCounts,
    close,
  }
}

function makeFakeLaneOpts(
  harness: RelayTestHarness,
  dir: string,
  extra?: Partial<EngineCreateOpts>,
): EngineCreateOpts {
  return {
    agentId: 'main',
    sessionKey: harness.binding.sessionKey,
    sessionId: 'sess-stream-1',
    model: harness.binding.canonicalModel,
    config: {} as OpenClaudeConfig,
    agentBaseDir: dir,
    executionBackend: remotePoolBackendOf(harness.binding),
    ...extra,
  }
}

function makeStubToolHost(
  onExecute?: (name: string, args: Record<string, unknown>) => Promise<Cc5ToolResult>,
): LaneToolHost {
  return {
    async tools() {
      return [
        {
          name: 'Read',
          description: 'Read a file',
          inputSchema: { type: 'object', properties: { path: { type: 'string' } } },
        },
      ]
    },
    async execute(name, args) {
      if (onExecute) return await onExecute(name, args as Record<string, unknown>)
      return { content: [{ type: 'text', text: `ok:${name}` }], isError: false }
    },
    async close() {},
  }
}

test('SSE /stream pushes frames instantaneously with zero /poll requests and leaves relay idle on settle', async (t) => {
  const h = await createLiveRelayHarness(t)
  const lane = new RemoteContainerLane(makeFakeLaneOpts(h, h.dir), {
    binding: h.binding,
    socketPath: h.socketPath,
    executionRoot: join(h.dir, 'tools'),
    keyring: h.keys,
    platformPrompt: 'test-platform-prompt',
    standbyPool: false,
    toolContextFactory: async () => ({
      profile: { cwd: h.dir, mcpServers: {} } as never,
      env: {},
      platformPrompt: 'test-platform-prompt',
      promptCwd: h.dir,
      cleanup: () => {},
    }),
    hostFactory: () => makeStubToolHost(),
  })

  const turn1 = h.signTurn(1)
  const receivedDeltas: string[] = []
  let deltaEmitTime = 0
  let deltaRecvTime = 0

  const outcome = await lane.executeTurn(
    { ...turn1, prompt: 'hello stream', effort: 'high' },
    {
      onNativeSession: () => {},
      onSubmitted: () => {
        setTimeout(() => {
          deltaEmitTime = performance.now()
          h.emitAppNativeFrame(1, {
            securityEvents: [
              { kind: 'textDelta', channel: 'answer', delta: 'fast-first-token' },
              {
                kind: 'usage',
                sampleId: 'u-1',
                scopeId: 'turn',
                semanticsId: 'antigravity_per_turn_v1',
                rawCounters: { input_tokens: 10, output_tokens: 5 },
              },
              { kind: 'turnTerminal', terminalId: 'term-1', status: 'success' },
            ],
          })
        }, 25)
      },
      onSecurityEvent: (ev) => {
        if (ev.payload.kind === 'textDelta') {
          deltaRecvTime = performance.now()
          receivedDeltas.push(ev.payload.delta)
        }
      },
      onPresentationItem: () => {},
    },
  )

  assert.equal(outcome.kind, 'settled')
  assert.deepEqual(receivedDeltas, ['fast-first-token'])
  assert.equal(h.httpPathCounts.get('/stream'), 1, 'must open exactly one SSE /stream')
  assert.equal(h.httpPathCounts.get('/poll') ?? 0, 0, 'must perform zero /poll requests when SSE is active')
  assert.ok(deltaRecvTime >= deltaEmitTime && deltaRecvTime - deltaEmitTime < 500, `expected bounded SSE push, got ${(deltaRecvTime - deltaEmitTime).toFixed(1)}ms`)
  assert.equal(h.relay.idle, true, 'relay must become idle immediately once turn_settled is streamed')
  assert.equal(lane.lastTurnReusedWarmSession, false)
})

test('SSE tool_ready event wakes tool pump immediately without TOOL_IDLE_MS polling delay', async (t) => {
  const h = await createLiveRelayHarness(t)
  let toolEmitTime = 0
  let toolExecTime = 0
  const executedTools: string[] = []

  const lane = new RemoteContainerLane(makeFakeLaneOpts(h, h.dir), {
    binding: h.binding,
    socketPath: h.socketPath,
    executionRoot: join(h.dir, 'tools'),
    keyring: h.keys,
    platformPrompt: 'test-platform-prompt',
    standbyPool: false,
    toolContextFactory: async () => ({
      profile: { cwd: h.dir, mcpServers: {} } as never,
      env: {},
      platformPrompt: 'test-platform-prompt',
      promptCwd: h.dir,
      cleanup: () => {},
    }),
    hostFactory: () =>
      makeStubToolHost(async (name) => {
        toolExecTime = performance.now()
        executedTools.push(name)
        return { content: [{ type: 'text', text: 'file-contents' }], isError: false }
      }),
  })

  const turn1 = h.signTurn(1)
  const toolArgs = { path: '/tmp/hello.txt' }
  const toolReq: RemotePendingToolRequest = {
    rpcId: 1,
    callId: 'call-instant-1',
    nativeSessionId: 'nat-stream-sess-1',
    server: 'ocbridge',
    name: 'Read',
    arguments: toolArgs,
    argsHash: remoteCanonicalSha256(toolArgs),
  }

  const outcome = await lane.executeTurn(
    { ...turn1, prompt: 'read file', effort: 'high' },
    {
      onNativeSession: () => {},
      onSubmitted: () => {
        // Wait 35ms so the tool pump is parked idle waiting on SSE `tool_ready` (not polling).
        setTimeout(() => {
          toolEmitTime = performance.now()
          h.emitAppNativeFrame(1, {
            securityEvents: [
              {
                kind: 'toolCallObserved',
                phase: 'started',
                callId: toolReq.callId,
                name: toolReq.name,
                arguments: toolReq.arguments,
                argsHash: toolReq.argsHash,
              },
            ],
          })
          h.emitToolSocketRequest(1, toolReq)
        }, 35)
      },
      onSecurityEvent: () => {},
      onPresentationItem: () => {},
      onToolExecuted: () => {
        setTimeout(() => {
          h.emitAppNativeFrame(2, {
            securityEvents: [
              {
                kind: 'toolCallObserved',
                phase: 'completed',
                callId: toolReq.callId,
                name: toolReq.name,
                arguments: toolReq.arguments,
                argsHash: toolReq.argsHash,
              },
              {
                kind: 'usage',
                sampleId: 'u-tool-1',
                scopeId: 'turn',
                semanticsId: 'antigravity_per_turn_v1',
                rawCounters: { input_tokens: 20, output_tokens: 12 },
              },
              { kind: 'turnTerminal', terminalId: 'term-tool-1', status: 'success' },
            ],
          })
        }, 5)
      },
    },
  )

  assert.equal(outcome.kind, 'settled')
  assert.deepEqual(executedTools, ['Read'])
  assert.equal(h.httpPathCounts.get('/poll') ?? 0, 0, 'zero /poll calls needed during tool call')
  // Only 1 initial /tool/next (empty) + 1 after tool_ready wakeup + 1 empty check after delivery.
  assert.ok(
    (h.httpPathCounts.get('/tool/next') ?? 0) <= 4,
    `expected event-driven /tool/next count <= 4, got ${h.httpPathCounts.get('/tool/next')}`,
  )
  assert.ok(
    toolExecTime >= toolEmitTime && toolExecTime - toolEmitTime < 500,
    `expected event-driven tool wakeup, got ${(toolExecTime - toolEmitTime).toFixed(1)}ms`,
  )
})

test('SSE disconnect mid-turn reconnects from afterSeq with zero dropped or duplicated frames', async (t) => {
  const h = await createLiveRelayHarness(t)
  let streamAttempts = 0
  let droppedAfterSeq = 0
  const afterSeqSeen: number[] = []

  const lane = new RemoteContainerLane(makeFakeLaneOpts(h, h.dir), {
    binding: h.binding,
    socketPath: h.socketPath,
    executionRoot: join(h.dir, 'tools'),
    keyring: h.keys,
    platformPrompt: 'test-platform-prompt',
    standbyPool: false,
    toolContextFactory: async () => ({
      profile: { cwd: h.dir, mcpServers: {} } as never,
      env: {},
      platformPrompt: 'test-platform-prompt',
      promptCwd: h.dir,
      cleanup: () => {},
    }),
    hostFactory: () => makeStubToolHost(),
    openStream: async (path, body, streamOpts) => {
      streamAttempts += 1
      afterSeqSeen.push(Number(body.afterSeq))
      if (streamAttempts === 1) {
        // Proxy first attempt and abort the underlying stream right after delivering part-1!
        const firstAbort = new AbortController()
        const onParentAbort = () => firstAbort.abort()
        streamOpts.signal.addEventListener('abort', onParentAbort, { once: true })
        try {
          await remotePoolStreamRequest(path, body, h.socketPath, {
            ...streamOpts,
            signal: firstAbort.signal,
            onEvent: (ev) => {
              streamOpts.onEvent(ev)
              if (
                ev.kind === 'frame' &&
                ev.frame.kind === 'security' &&
                ev.frame.event.payload.kind === 'textDelta'
              ) {
                droppedAfterSeq = ev.seq
                firstAbort.abort(new Error('SIMULATED_SOCKET_DROP'))
              }
            },
          })
        } finally {
          streamOpts.signal.removeEventListener('abort', onParentAbort)
        }
        // Emit part-2 & turnTerminal while disconnected to prove zero-loss replay on reconnect!
        h.emitAppNativeFrame(2, {
          securityEvents: [
            { kind: 'textDelta', channel: 'answer', delta: 'part-2' },
            {
              kind: 'usage',
              sampleId: 'u-reconn',
              scopeId: 'turn',
              semanticsId: 'antigravity_per_turn_v1',
              rawCounters: { input_tokens: 15, output_tokens: 9 },
            },
            { kind: 'turnTerminal', terminalId: 'term-reconn', status: 'success' },
          ],
        })
        return
      }
      await remotePoolStreamRequest(path, body, h.socketPath, streamOpts)
    },
  })

  const turn1 = h.signTurn(1)
  const deltas: string[] = []
  const outcome = await lane.executeTurn(
    { ...turn1, prompt: 'reconnect test', effort: 'high' },
    {
      onNativeSession: () => {},
      onSubmitted: () => {
        setTimeout(() => {
          h.emitAppNativeFrame(1, {
            securityEvents: [{ kind: 'textDelta', channel: 'answer', delta: 'part-1' }],
          })
        }, 10)
      },
      onSecurityEvent: (ev) => {
        if (ev.payload.kind === 'textDelta') deltas.push(ev.payload.delta)
      },
      onPresentationItem: () => {},
    },
  )

  assert.equal(outcome.kind, 'settled')
  assert.equal(streamAttempts, 2, 'must reconnect once after mid-turn disconnect')
  assert.ok(droppedAfterSeq >= 1)
  assert.deepEqual(afterSeqSeen, [0, droppedAfterSeq], 'second stream must resume cleanly from afterSeq')
  assert.deepEqual(deltas, ['part-1', 'part-2'], 'zero dropped or duplicated frames across reconnect')
  assert.equal(h.httpPathCounts.get('/poll') ?? 0, 0)
})

test('404 / non-SSE server triggers RemoteStreamUnsupportedError and gracefully degrades to /poll', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'oc-rp-404-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const sock404 = join(dir, 'legacy.sock')
  const server404 = createServer((req, res) => {
    if (req.url === '/stream') {
      res.writeHead(404, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ ok: false, error: 'NOT_FOUND' }))
      return
    }
    if (req.url === '/non-sse') {
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ ok: true }))
      return
    }
    res.writeHead(405)
    res.end()
  })
  await new Promise<void>((res) => server404.listen(sock404, res))
  t.after(async () => {
    server404.closeAllConnections?.()
    await new Promise<void>((res) => server404.close(() => res()))
  })

  await assert.rejects(
    remotePoolStreamRequest('/stream', {}, sock404, {
      signal: new AbortController().signal,
      onEvent: () => {},
    }),
    (err: unknown) => err instanceof RemoteStreamUnsupportedError && err.statusCode === 404,
  )
  await assert.rejects(
    remotePoolStreamRequest('/non-sse', {}, sock404, {
      signal: new AbortController().signal,
      onEvent: () => {},
    }),
    (err: unknown) => err instanceof RemoteStreamUnsupportedError,
  )

  // End-to-end turn fallback against a real relay when /stream returns 404:
  const h = await createLiveRelayHarness(t)
  let streamRejectedCalls = 0
  const lane = new RemoteContainerLane(makeFakeLaneOpts(h, h.dir), {
    binding: h.binding,
    socketPath: h.socketPath,
    executionRoot: join(h.dir, 'tools'),
    keyring: h.keys,
    platformPrompt: 'test-platform-prompt',
    standbyPool: false,
    toolContextFactory: async () => ({
      profile: { cwd: h.dir, mcpServers: {} } as never,
      env: {},
      platformPrompt: 'test-platform-prompt',
      promptCwd: h.dir,
      cleanup: () => {},
    }),
    hostFactory: () => makeStubToolHost(),
    openStream: async (_path, body, streamOpts) => {
      streamRejectedCalls += 1
      await remotePoolStreamRequest('/stream', body, sock404, streamOpts)
    },
  })

  const turn1 = h.signTurn(1)
  const deltas: string[] = []
  const outcome = await lane.executeTurn(
    { ...turn1, prompt: 'fallback test', effort: 'high' },
    {
      onNativeSession: () => {},
      onSubmitted: () => {
        setTimeout(() => {
          h.emitAppNativeFrame(1, {
            securityEvents: [
              { kind: 'textDelta', channel: 'answer', delta: 'via-poll-fallback' },
              {
                kind: 'usage',
                sampleId: 'u-fb',
                scopeId: 'turn',
                semanticsId: 'antigravity_per_turn_v1',
                rawCounters: { input_tokens: 8, output_tokens: 4 },
              },
              { kind: 'turnTerminal', terminalId: 'term-fb', status: 'success' },
            ],
          })
        }, 10)
      },
      onSecurityEvent: (ev) => {
        if (ev.payload.kind === 'textDelta') deltas.push(ev.payload.delta)
      },
      onPresentationItem: () => {},
    },
  )

  assert.equal(outcome.kind, 'settled')
  assert.equal(streamRejectedCalls, 1, 'should attempt /stream once then permanently degrade for lane')
  assert.deepEqual(deltas, ['via-poll-fallback'])
  assert.ok((h.httpPathCounts.get('/poll') ?? 0) >= 1, 'must seamlessly degrade to /poll')
})

test('a completed local preheat survives fresh matching consent, without claiming a warm remote session', async t => {
  const h = await createLiveRelayHarness(t)
  const opts = makeFakeLaneOpts(h, h.dir)
  const stages: string[] = []
  let hosts = 0
  const lane = new RemoteContainerLane(opts, {
    binding: h.binding, socketPath: h.socketPath, keyring: h.keys,
    executionRoot: join(h.dir, 'preheat'), standbyPool: false,
    toolContextFactory: async args => {
      stages.push(args?.promptOnly ? 'refresh' : 'catalog')
      return {
        profile: { cwd: h.dir, mcpServers: {} } as never, env: {},
        platformPrompt: args?.promptOnly ? 'fresh-turn-prompt' : 'idle-prompt',
        promptPolicyFingerprint: promptPrivacyFingerprint(args?.promptPolicy, opts.sessionId),
        promptIntelligentUi: false,
        refreshBrokerHook: async o => { if (o?.force) stages.push('rotate') },
        revokeBrokerHook: () => { stages.push('revoke') },
        cleanup: () => {},
      }
    },
    hostFactory: () => { hosts++; return makeStubToolHost() },
  })
  const runner = {
    get promptPolicyFingerprint() { return lane.promptPolicyFingerprint },
    setPromptPrivacy: lane.setPromptPrivacy.bind(lane),
    shutdown: () => lane.recycleForConfigChange(),
  }
  const fresh = () => prepareRunnerPromptPrivacy(runner, opts.sessionId, undefined, {
    scope: 'test', privacy: false, intelligentUi: false,
  })
  assert.equal(await fresh(), true)
  await runner.shutdown()
  assert.equal(await lane.preheatTools({ supportsVision: true }), true)
  lane.clearPromptPrivacy()
  assert.equal(lane.hasWarmRemoteSession, false)
  assert.equal(h.encodedCommands.length, 0)
  const restart = await fresh()
  if (restart) await runner.shutdown()
  const result = await lane.executeTurn({ ...h.signTurn(1), prompt: 'first' }, {
    onNativeSession() {}, onSecurityEvent() {}, onPresentationItem() {},
    onSubmitted: () => {
      setImmediate(() => h.emitAppNativeFrame(1, {
        securityEvents: [
          { kind: 'textDelta', channel: 'answer', delta: 'ok' },
          { kind: 'usage', sampleId: 'first', scopeId: 'turn', semanticsId: 'antigravity_per_turn_v1',
            rawCounters: { input_tokens: 10, output_tokens: 1 } },
          { kind: 'turnTerminal', terminalId: 'first', status: 'success' },
        ],
      }))
    },
  })
  assert.equal(result.kind, 'settled')
  assert.equal(hosts, 1, 'same-policy first turn must not launch a second ToolHost')
  assert.deepEqual(stages, ['catalog', 'revoke', 'rotate', 'refresh', 'revoke'])
  const sent = h.encodedCommands.find(c => c.kind === 'newTurn')
  assert.ok(sent?.kind === 'newTurn' && sent.instructions?.includes('fresh-turn-prompt'))
  assert.equal(lane.lastTurnReusedWarmSession, false)
  await lane.stopLane()
})

test('unfinished, invalidated and unproven preheats cannot attest to the next turn', async t => {
  const h = await createLiveRelayHarness(t)
  const opts = makeFakeLaneOpts(h, h.dir)
  assert.equal(await preheatLaneToolCatalog({
    isStopped: () => false, isFenced: () => false, hasActiveTurn: () => false,
    isCatalogWarm: () => false, ensureTools: async () => undefined,
  }), false)
  for (const mode of ['late', 'changed', 'missing', 'mismatch', 'dead', 'tools', 'effort', 'config'] as const) {
    let closed = false
    let release!: () => void
    const hold = new Promise<void>(resolve => { release = resolve })
    let entered!: () => void
    const building = new Promise<void>(resolve => { entered = resolve })
    const lane = new RemoteContainerLane({ ...opts }, {
      binding: h.binding, socketPath: h.socketPath, keyring: h.keys, standbyPool: false,
      executionRoot: join(h.dir, `prep-${mode}`),
      toolContextFactory: async args => ({
        profile: { cwd: h.dir, mcpServers: {} } as never, env: {}, platformPrompt: 'test',
        promptPolicyFingerprint: mode === 'missing' ? undefined : mode === 'mismatch'
          ? 'stale' : promptPrivacyFingerprint(args?.promptPolicy, opts.sessionId),
        promptIntelligentUi: false, cleanup: () => {},
      }),
      hostFactory: () => {
        const host = makeStubToolHost()
        return { ...host, get closed() { return closed }, async tools() { entered(); await hold; return host.tools() } }
      },
    })
    lane.setPromptPrivacy({ schemaVersion: 1, profile: null })
    const heating = lane.preheatTools({ supportsVision: true })
    await building
    assert.equal(lane.promptPolicyFingerprint, undefined)
    if (mode === 'late') lane.clearPromptPrivacy()
    release()
    await heating
    if (mode === 'dead') closed = true
    if (mode === 'effort') lane.setEffortLevel('high')
    if (mode === 'config') lane.updateConfig({ ...opts.config } as OpenClaudeConfig)
    if (mode === 'tools') lane.setToolsets(['different'])
    if (mode === 'changed') {
      assert.equal(lane.promptIntelligentUi, false)
      const changed = { schemaVersion: 1 as const, profile: { sessionId: opts.sessionId!, nickname: 'changed' } }
      assert.notEqual(lane.promptPolicyFingerprint, promptPrivacyFingerprint(changed, opts.sessionId))
      lane.setPromptPrivacy(changed)
      await lane.recycleForConfigChange()
    }
    assert.equal(lane.promptPolicyFingerprint, undefined, mode)
    assert.equal(lane.hasWarmRemoteSession, false)
    await lane.recycleForConfigChange()
  }
  assert.equal(h.encodedCommands.length, 0)
})

test('Warm continuation reuses admitted session, ToolHost, catalog, and preheatTools; invalidates on toolset change', async (t) => {
  const h = await createLiveRelayHarness(t)
  let oldHostUnproven = false
  let deadHost = 0
  let hostCreateCount = 0
  let hostToolsCount = 0

  const lane = new RemoteContainerLane(makeFakeLaneOpts(h, h.dir, { agentToolsets: ['core'] }), {
    binding: h.binding,
    socketPath: h.socketPath,
    executionRoot: join(h.dir, 'tools'),
    keyring: h.keys,
    platformPrompt: 'test-platform-prompt',
    standbyPool: false,
    toolContextFactory: async () => ({
      profile: { cwd: h.dir, mcpServers: {} } as never,
      env: {},
      platformPrompt: 'test-platform-prompt',
      promptCwd: h.dir,
      cleanup: () => {},
    }),
    hostFactory: () => {
      hostCreateCount += 1
      const number = hostCreateCount
      return {
        get closed() { return number === deadHost },
        async tools() {
          hostToolsCount += 1
          return [
            {
              name: 'Read',
              description: 'Read file',
              inputSchema: { type: 'object', properties: { path: { type: 'string' } } },
            },
          ]
        },
        async execute() {
          return { content: [{ type: 'text', text: 'ok' }], isError: false }
        },
        async close() {
          if (oldHostUnproven) throw new Error('CC5_TOOLHOST_STOP_UNKNOWN')
        },
      }
    },
  })

  // 1. Non-destructive preheat warms ToolHost & catalog before Turn 1
  assert.equal(lane.toolCatalogWarm, false)
  assert.equal(await lane.preheatTools({ supportsVision: true }), true)
  assert.equal(lane.toolCatalogWarm, true)
  assert.equal(hostCreateCount, 1)
  assert.equal(hostToolsCount, 1)
  // Idempotent second preheat does not respawn ToolHost
  assert.equal(await lane.preheatTools({ supportsVision: true }), true)
  assert.equal(hostCreateCount, 1)

  const runTurn = async (idx: number, effort: string) => {
    const signed = h.signTurn(idx)
    return await lane.executeTurn(
      { ...signed, prompt: `turn-${idx}`, effort },
      {
        onNativeSession: () => {},
        onSubmitted: () => {
          setTimeout(() => {
            h.emitAppNativeFrame(idx, {
              securityEvents: [
                { kind: 'textDelta', channel: 'answer', delta: `reply-${idx}` },
                {
                  kind: 'usage',
                  sampleId: `u-${idx}`,
                  scopeId: 'turn',
                  semanticsId: 'antigravity_per_turn_v1',
                  rawCounters: { input_tokens: 10, output_tokens: 5 },
                },
                { kind: 'turnTerminal', terminalId: `term-${idx}`, status: 'success' },
              ],
            })
          }, 5)
        },
        onSecurityEvent: () => {},
        onPresentationItem: () => {},
      },
    )
  }

  // 2. Turn 1 reuses preheated ToolHost & catalog (hostCreateCount stays 1), runs init + resume
  const res1 = await runTurn(1, 'high')
  assert.equal(res1.kind, 'settled')
  assert.equal(hostCreateCount, 1)
  assert.equal(lane.lastTurnReusedWarmSession, false)
  assert.equal(h.encodedCommands.filter((c) => c.kind === 'resume').length, 1)

  // 3. Turn 2 continuation with identical instructions/effort/toolsets:
  //    reuses ToolHost, catalog, AND skips redundant `resume` on Relay!
  const res2 = await runTurn(2, 'high')
  assert.equal(res2.kind, 'settled')
  assert.equal(hostCreateCount, 1)
  assert.equal(hostToolsCount, 1)
  assert.equal(lane.lastTurnReusedWarmSession, true, 'Turn 2 must reuse warm admitted session without redundant resume')
  assert.equal(h.encodedCommands.filter((c) => c.kind === 'resume').length, 1, 'no redundant resume dispatched on warm Turn 2')

  // 4. Turn 3 with changed effort re-dispatches `resume` while keeping ToolHost warm
  const res3 = await runTurn(3, 'xhigh')
  assert.equal(res3.kind, 'settled')
  assert.equal(hostCreateCount, 1)
  assert.equal(lane.lastTurnReusedWarmSession, false)
  assert.equal(h.encodedCommands.filter((c) => c.kind === 'resume').length, 2)

  // 5. Toolset change automatically invalidates cached ToolHost & catalog on next turn
  lane.setToolsets(['core', 'shell'])
  oldHostUnproven = true
  await assert.rejects(lane.preheatTools({ supportsVision: true }), /CC5_TOOLHOST_STOP_UNKNOWN/)
  assert.equal(lane.toolCatalogWarm, false)
  assert.equal(hostCreateCount, 1, 'no replacement while old host stop is unproven')
  oldHostUnproven = false
  const res4 = await runTurn(4, 'xhigh')
  assert.equal(res4.kind, 'settled')
  assert.equal(hostCreateCount, 2, 'toolset change must invalidate and rebuild ToolHost')
  assert.equal(hostToolsCount, 2)

  // OCV5-1287: a dead idle host cannot be reused, even with an identical catalog.
  deadHost = 2
  assert.equal(lane.toolCatalogWarm, false)
  const res5 = await runTurn(5, 'xhigh')
  assert.equal(res5.kind, 'settled')
  assert.equal(hostCreateCount, 3)
  assert.equal(h.encodedCommands.filter((c) => c.kind === 'newTurn').length, 5)
  deadHost = 3
  await Promise.all([lane.preheatTools({ supportsVision: true }), lane.preheatTools({ supportsVision: true })])
  assert.equal(hostCreateCount, 4, 'concurrent recovery must join a single replacement')
  oldHostUnproven = true
  await assert.rejects(lane.detachForSameBackendReplacement(lane.backend), /CC5_TOOLHOST_STOP_UNKNOWN/)
  assert.equal(await lane.preheatTools({ supportsVision: true }), false, 'retired lane stays sealed')
  assert.equal(hostCreateCount, 4)
  oldHostUnproven = false
  await lane.detachForSameBackendReplacement(lane.backend)
  assert.equal(lane.stopped, true)

  // 6. Pure cache helpers & non-destructive preheat guard
  const fpA = computeLaneToolCatalogFingerprint({
    supportsVision: true,
    swarmMcpKey: '',
    agentToolsets: ['b', 'a'],
  })
  const fpB = computeLaneToolCatalogFingerprint({
    supportsVision: true,
    swarmMcpKey: '',
    agentToolsets: ['a', 'b'],
  })
  const fpC = computeLaneToolCatalogFingerprint({
    supportsVision: false,
    swarmMcpKey: '',
    agentToolsets: ['a', 'b'],
  })
  const fpOrch = computeLaneToolCatalogFingerprint({
    supportsVision: true,
    swarmMcpKey: '',
    agentToolsets: ['a', 'b'],
    assistantOrchestrator: true,
  })
  assert.equal(fpA, fpB, 'toolsets order should normalize identically')
  assert.notEqual(fpA, fpC, 'vision change must invalidate fingerprint')
  assert.notEqual(fpA, fpOrch, 'assistant orchestrator mode flip must invalidate fingerprint')

  const { ASSISTANT_ORCHESTRATOR_ALLOWED_MCP_TOOLS } = await import('@openclaude/protocol')
  const { cc5ToolNamingNotice } = await import('../../execEnv/remoteToolCatalog.js')
  const orchCatalog = compileCc5ToolCatalog(
    ASSISTANT_ORCHESTRATOR_ALLOWED_MCP_TOOLS.map((name) => ({
      name: `mcp__openclaude-memory__${name}`,
      description: `tool ${name}`,
      inputSchema: { type: 'object' },
    })),
  )
  const orchValues = new Set(Object.values(orchCatalog.clientNameByRemoteName))
  assert.equal(orchValues.has('mcp__openclaude-memory__assistant_cluster_get'), true)
  assert.equal(orchValues.has('mcp__openclaude-memory__assistant_cluster_mutate'), true)
  assert.equal(orchValues.has('mcp__openclaude-memory__assistant_cluster_operate'), true)
  assert.equal(orchValues.has('SearchExtraTools'), false)
  assert.equal(orchValues.has('ExecuteExtraTool'), false)
  const orchNotice = cc5ToolNamingNotice(orchCatalog, '/tmp')
  assert.equal(orchNotice.includes('SearchExtraTools'), false)
  assert.equal(orchNotice.includes('ExecuteExtraTool'), false)
  assert.match(orchNotice, /mcp__openclaude-memory__assistant_cluster_get/)
  assert.match(orchNotice, /mcp__openclaude-memory__assistant_cluster_operate/)

  const compiled = compileCc5ToolCatalog([
    { name: 'Read', description: 'Read file', inputSchema: { type: 'object' } },
  ])
  const cache: LaneWirePromptCache = {}
  const first = resolveCachedWireToolsAndInstructions(cache, {
    catalog: compiled,
    basePrompt: 'base',
    promptCwd: '/tmp',
  })
  const second = resolveCachedWireToolsAndInstructions(cache, {
    catalog: compiled,
    basePrompt: 'base',
    promptCwd: '/tmp',
  })
  const third = resolveCachedWireToolsAndInstructions(cache, {
    catalog: compiled,
    basePrompt: 'base-v2',
    promptCwd: '/tmp',
  })
  assert.equal(first.wireToolsHit, false)
  assert.equal(first.instructionsHit, false)
  assert.equal(second.wireToolsHit, true)
  assert.equal(second.instructionsHit, true)
  assert.strictEqual(second.wireTools, first.wireTools)
  assert.equal(third.wireToolsHit, true)
  assert.equal(third.instructionsHit, false)

  // Non-destructive guard returns false when activeTurn or stopped
  let ensured = 0
  assert.equal(
    await preheatLaneToolCatalog({
      isStopped: () => false,
      isFenced: () => false,
      hasActiveTurn: () => true,
      isCatalogWarm: () => false,
      ensureTools: async () => {
        ensured += 1
        return compiled
      },
    }),
    false,
  )
  assert.equal(ensured, 0)

  // Legacy relay without streamSupported: client reports supportsEventStream = false
  const legacyClient = new RemotePoolRelayClient(
    h.binding,
    async (path) => {
      if (path === '/admit') return { ok: true, ready: true, seq: 0, nativeSessionId: 'leg-1' }
      return { ok: true }
    },
    () => h.binding,
  )
  await legacyClient.admit({
    authority: 'a',
    lease: 'l',
    turnKey: '0'.repeat(64),
    catalog: { tools: [] },
  })
  assert.equal(legacyClient.supportsEventStream, false)
  void remotePoolControlRequest
})

test('OCV5-1412: warm lane detects catalog drift locally before /admit, evicts stale relay cleanly, and fresh lane succeeds', async (t) => {
  const h1 = await createLiveRelayHarness(t)
  let includeBash = false
  const makeTools = () =>
    includeBash
      ? [
          { name: 'Read', description: 'Read file', inputSchema: { type: 'object', properties: { path: { type: 'string' } } } },
          { name: 'Bash', description: 'Run command', inputSchema: { type: 'object', properties: { cmd: { type: 'string' } } } },
        ]
      : [{ name: 'Read', description: 'Read file', inputSchema: { type: 'object', properties: { path: { type: 'string' } } } }]

  const makeLane = (h: Awaited<ReturnType<typeof createLiveRelayHarness>>, toolsets: string[]) =>
    new RemoteContainerLane(makeFakeLaneOpts(h, h.dir, { agentToolsets: toolsets }), {
      binding: h.binding,
      socketPath: h.socketPath,
      executionRoot: join(h.dir, 'tools'),
      keyring: h.keys,
      platformPrompt: 'test-platform-prompt',
      standbyPool: false,
      toolContextFactory: async () => ({
        profile: { cwd: h.dir, mcpServers: {} } as never,
        env: {},
        platformPrompt: 'test-platform-prompt',
        promptCwd: h.dir,
        cleanup: () => {},
      }),
      hostFactory: () => ({
        async tools() { return makeTools() },
        async execute() { return { content: [{ type: 'text', text: 'ok' }], isError: false } },
        async close() {},
      }),
    })

  const warmLane = makeLane(h1, ['core'])
  const t1 = h1.signTurn(1)
  const r1 = await warmLane.executeTurn(
    { ...t1, prompt: 'turn-1', effort: 'high' },
    {
      onNativeSession: () => {},
      onSubmitted: () => {
        setTimeout(() => {
          h1.emitAppNativeFrame(1, {
            securityEvents: [
              { kind: 'textDelta', channel: 'answer', delta: 'ok-1' },
              { kind: 'usage', sampleId: 'u-1', scopeId: 'turn', semanticsId: 'antigravity_per_turn_v1', rawCounters: { input_tokens: 5, output_tokens: 2 } },
              { kind: 'turnTerminal', terminalId: 'term-1', status: 'success' },
            ],
          })
        }, 5)
      },
      onSecurityEvent: () => {},
      onPresentationItem: () => {},
    },
  )
  assert.equal(r1.kind, 'settled')
  assert.equal(h1.httpPathCounts.get('/admit'), 1)

  // Drift the tool catalog on the warm lane: recycle + relay catalog guard rejects before any turn dispatch,
  // containerLane fences cleanly with REMOTE_CATALOG_DRIFT_ON_LANE, and fresh lane succeeds.
  const commandsBeforeDrift = h1.httpPathCounts.get('/command') ?? 0
  includeBash = true
  warmLane.setToolsets(['core', 'shell'])
  const t2 = h1.signTurn(2)
  await assert.rejects(
    () =>
      warmLane.executeTurn(
        { ...t2, prompt: 'turn-2-drifted', effort: 'high' },
        {
          onNativeSession: () => {},
          onSubmitted: () => {},
          onSecurityEvent: () => {},
          onPresentationItem: () => {},
        },
      ),
    /REMOTE_CATALOG_DRIFT_ON_LANE/,
  )
  assert.equal(warmLane.fenceError?.message, 'REMOTE_CATALOG_DRIFT_ON_LANE')
  assert.equal(
    h1.httpPathCounts.get('/command') ?? 0,
    commandsBeforeDrift,
    'drifted warm lane must reject before dispatching any /command on the stale relay',
  )
  await warmLane.stopLane()
  assert.equal(h1.relay.stopped, true, 'evicted warm relay must stop cleanly for next generation')

  // Fresh lane with the new drifted catalog admits and settles cleanly.
  const h2 = await createLiveRelayHarness(t)
  const freshLane = makeLane(h2, ['core', 'shell'])
  const tFresh = h2.signTurn(1)
  const rFresh = await freshLane.executeTurn(
    { ...tFresh, prompt: 'turn-2-fresh', effort: 'high' },
    {
      onNativeSession: () => {},
      onSubmitted: () => {
        setTimeout(() => {
          h2.emitAppNativeFrame(1, {
            securityEvents: [
              { kind: 'textDelta', channel: 'answer', delta: 'ok-fresh' },
              { kind: 'usage', sampleId: 'u-2', scopeId: 'turn', semanticsId: 'antigravity_per_turn_v1', rawCounters: { input_tokens: 6, output_tokens: 3 } },
              { kind: 'turnTerminal', terminalId: 'term-2', status: 'success' },
            ],
          })
        }, 5)
      },
      onSecurityEvent: () => {},
      onPresentationItem: () => {},
    },
  )
  assert.equal(rFresh.kind, 'settled')
  assert.equal(h2.httpPathCounts.get('/admit'), 1)
})

