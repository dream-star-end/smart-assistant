/**
 * Regression suite for OCV5-1002 P1-1:
 * `REMOTE_TOOL_RECEIPT_UNPROVEN` terminal settlement reconciliation in `RemotePoolRelay`.
 *
 * Covers:
 * 1. Unit contract for `areRelayToolsSettled`, `waitRelayToolAcknowledgements`, and `verifyObservedToolsAtTerminal`.
 * 2. Exact 2026-12-02 production incident reproduction (`agy_24f293b3cbdd_223` observed on native stdout
 *    but never submitted over `tool-socket`, followed by subsequent completed tools and `turnTerminal(success)`).
 * 3. Normal in-flight tool still waits for `/tool/ack` before emitting `turn_settled`.
 * 4. Submitted tool in `this.tools` missing `/tool/result` or `/tool/ack` still fails closed with
 *    `REMOTE_TOOL_RECEIPT_UNPROVEN`.
 * 5. Real security violations (unobserved/forged `tool-request`, or `toolCallObserved(completed)` without
 *    `tool-socket` receipt) still fail closed immediately.
 */
import assert from 'node:assert/strict'
import { createHash, generateKeyPairSync, randomUUID, sign } from 'node:crypto'
import { EventEmitter } from 'node:events'
import { mkdtempSync, readdirSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { PassThrough } from 'node:stream'
import test from 'node:test'
import type { ChildProcessWithoutNullStreams } from 'node:child_process'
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
  type RemoteControlReply,
  type RemoteDriverCommand,
  type RemoteSecurityEvent,
  type TurnLease,
} from '@openclaude/protocol'
import type { DriverWorkerClient, DriverWorkerInfo } from '../driverWorkerClient.js'
import { RemotePoolRelay } from '../relay.js'
import { remotePoolStreamRequest } from '../remotePoolTransport.js'
import {
  areRelayToolsSettled,
  verifyObservedToolsAtTerminal,
  waitRelayToolAcknowledgements,
  type PendingToolState,
} from '../relayToolCancel.js'
import {
  remotePoolBackendOf,
  type RemotePoolBinding,
  type RemotePoolFinancePort,
  type RemotePoolHostPort,
  type RemotePoolLaneSpec,
  type RemoteRelayedFrame,
} from '../types.js'

const HEX64_A = 'a'.repeat(64)
const HEX64_B = 'b'.repeat(64)
const HEX64_C = 'c'.repeat(64)

function pause(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms))
}

function makePendingTool(overrides: Partial<PendingToolState> = {}): PendingToolState {
  const args = { file_path: '/tmp/a.ts' }
  return {
    seq: 1,
    wireBody: { callId: 'call-1' },
    request: {
      rpcId: 1,
      callId: 'call-1',
      nativeSessionId: 'sess-1',
      server: 'ocbridge',
      name: 'Read',
      arguments: args,
      argsHash: remoteCanonicalSha256(args),
    },
    delivered: true,
    acknowledged: true,
    result: { content: [{ type: 'text', text: 'ok' }], isError: false },
    ...overrides,
  }
}

function makeFakeChild(): {
  readonly proc: ChildProcessWithoutNullStreams
  readonly emitLine: (row: unknown) => void
  readonly onWritten: (fn: (row: Record<string, unknown>) => void) => void
} {
  const stdin = new PassThrough()
  const stdout = new PassThrough()
  const stderr = new PassThrough()
  const proc = new EventEmitter() as unknown as ChildProcessWithoutNullStreams & {
    stdin: PassThrough
    stdout: PassThrough
    stderr: PassThrough
    kill: () => boolean
  }
  proc.stdin = stdin
  proc.stdout = stdout
  proc.stderr = stderr
  proc.kill = () => {
    proc.emit('close', 0, 'SIGKILL')
    return true
  }
  const listeners: Array<(row: Record<string, unknown>) => void> = []
  let buf = ''
  stdin.on('data', (chunk: Buffer) => {
    buf += chunk.toString('utf8')
    let idx = buf.indexOf('\n')
    while (idx >= 0) {
      const line = buf.slice(0, idx).trim()
      buf = buf.slice(idx + 1)
      if (line) {
        const parsed = JSON.parse(line) as Record<string, unknown>
        for (const fn of listeners) fn(parsed)
      }
      idx = buf.indexOf('\n')
    }
  })
  return {
    proc,
    emitLine: (row: unknown) => {
      stdout.write(`${JSON.stringify(row)}\n`)
    },
    onWritten: (fn) => {
      listeners.push(fn)
    },
  }
}

function createRelayTestHarness(opts: {
  readonly settlement?: "deferred" | "unverified" | "conflict"
  readonly pendingDiag?: { readonly failureStage?: string; readonly reason?: string }
  readonly toolAckTimeoutMs?: number
  readonly authorizeTimeoutMs?: number
} = {}) {
  const td = mkdtempSync(join(tmpdir(), 'oc-relay-receipt-'))
  const journalDir = join(td, 'journal')
  const kp = generateKeyPairSync('ed25519')
  const keyId = 'v4-receipt-key'
  const keyring: AuthorityKeyring = new Map([
    [keyId, new Uint8Array(Buffer.from(kp.publicKey.export({ format: 'jwk' }).x!, 'base64url'))],
  ])

  const opId = randomUUID()
  const runId = randomUUID()
  const profileId = `p-${randomUUID().toLowerCase()}`
  const nativeSessionId = '24f293b3-cbdd-414c-ba11-d29268dd315d'
  const sessionKey = `agent:main:webchat:dm:receipt-${randomUUID().slice(0, 8)}`
  const canonicalModel = 'antigravity-gemini-4-neon-remote'
  const upstreamModel = 'gemini-4-neon-high'

  const binding: RemotePoolBinding = {
    version: REMOTE_DRIVER_PROTOCOL_VERSION,
    backendKind: REMOTE_DRIVER_BACKEND,
    operationId: opId,
    runId,
    uid: '3',
    containerDbId: '7',
    dockerId: 'd'.repeat(64),
    sessionKey,
    canonicalModel,
    upstreamModel,
    driverId: 'antigravity',
    engineId: 'antigravity',
    authorityEngine: 'antigravity',
    driverVersion: '1.0.0',
    driverDigest: HEX64_A,
    coreDigest: HEX64_B,
    probeFingerprint: HEX64_C,
    manifestSha256: 'e'.repeat(64),
    generation: '1',
    profileId,
    authEpoch: 'epoch-1002-1',
    capability: 'f'.repeat(64),
    expiresAt: Date.now() + 600_000,
  }

  const spec: RemotePoolLaneSpec = {
    controllerPath: '/opt/openclaude/remote-driver/controller.py',
    controllerSha256: HEX64_B,
    manifest: {
      version: 4,
      driverId: 'antigravity',
      engineId: 'antigravity',
      operationId: opId,
      runId,
      generation: '1',
      profileId,
      authEpoch: 'epoch-1002-1',
      model: upstreamModel,
      driverDigest: HEX64_A,
      coreDigest: HEX64_B,
      root: join(td, 'remote-root'),
    },
    driverContext: {},
    verifiedProbe: {
      schemaVersion: 4,
      engineId: 'antigravity',
      driverId: 'antigravity',
      driverVersion: '1.0.0',
      cliVersion: '1.5.18',
      cliSha256: HEX64_A,
      authPresent: true,
      accountObserved: true,
      planType: 'consumer',
      source: 'antigravity-cli:models',
      freshness: 'cli-observed',
      observedAt: '2026-12-02T20:15:33Z',
      rawResponseSha256: HEX64_C,
      models: [],
    },
  }

  const driverInfo: DriverWorkerInfo = {
    driverId: 'antigravity',
    engineId: 'antigravity',
    authorityEngine: 'antigravity',
    driverVersion: '1.0.0',
    driverDigest: HEX64_A,
    coreDigest: HEX64_B,
    usagePolicy: {
      mode: 'per_turn',
      semanticsId: 'agy-per-turn-v1',
      inputField: 'input_tokens',
      outputField: 'output_tokens',
      cacheReadField: 'cache_read_tokens',
      inputIncludesCacheRead: false,
      outputIncludesReasoning: true,
      allowCacheWrite: false,
    },
    meta: {},
  }

  const appChild = makeFakeChild()
  const socketChild = makeFakeChild()
  let appSeq = 0
  let frameSeq = 0
  let socketReqSeq = 0
  let financeTerminalCalls = 0

  const fakeWorker = {
    async info() {
      return driverInfo
    },
    async encode(_driverId: string, command: RemoteDriverCommand, nativeState: Record<string, unknown>) {
      const immediateControlReplies: RemoteControlReply[] = []
      if (command.kind === 'initialize' || command.kind === 'resume' || command.kind === 'newTurn') {
        immediateControlReplies.push({
          commandId: command.commandId,
          commandKind: command.kind,
          ok: true,
          nativeSessionId,
        })
      }
      return {
        lines: [JSON.stringify(command)],
        nextNativeState: { ...nativeState, sessionId: nativeSessionId },
        immediateControlReplies,
      }
    },
    async decode(
      _driverId: string,
      req: {
        rawBytes: Buffer
        frameSeq: number
        nativeState: Record<string, unknown>
        envelope: {
          operationId: string
          generation: string
          profileId: string
          authEpoch: string
          authorityTurnId: string
        }
        eventSeqStart: number
      },
    ) {
      const parsed = JSON.parse(req.rawBytes.toString('utf8')) as {
        securityEvents?: Array<RemoteSecurityEvent['payload']>
        controlReplies?: RemoteControlReply[]
      }
      let nextSeq = req.eventSeqStart
      const securityEvents: RemoteSecurityEvent[] = (parsed.securityEvents ?? []).map((payload) => ({
        protocolVersion: REMOTE_DRIVER_PROTOCOL_VERSION,
        seq: nextSeq++,
        driverId: 'antigravity',
        driverVersion: '1.0.0',
        operationId: req.envelope.operationId,
        generation: req.envelope.generation,
        profileId: req.envelope.profileId,
        authEpoch: req.envelope.authEpoch,
        authorityTurnId: req.envelope.authorityTurnId,
        nativeSessionId,
        rawFrameRef: {
          channel: 'native',
          frameSeq: req.frameSeq,
          sha256: createHash('sha256').update(req.rawBytes).digest('hex'),
        },
        payload,
      }))
      return {
        securityEvents,
        presentation: [],
        controlReplies: parsed.controlReplies ?? [],
        nextNativeState: { ...req.nativeState, sessionId: nativeSessionId },
      }
    },
    async close() {},
  } as unknown as DriverWorkerClient

  const fakeHostPort: RemotePoolHostPort = {
    async preflight() {
      return { memoryOk: true, activeSessions: 0 }
    },
    async provision() {},
    open(kind: 'tool-socket' | 'launch') {
      if (kind === 'tool-socket') {
        queueMicrotask(() => {
          socketChild.emitLine({
            version: 4,
            driverId: 'antigravity',
            engineId: 'antigravity',
            kind: 'socket-ready',
            operationId: opId,
            runId,
            generation: '1',
          })
        })
        return socketChild.proc
      }
      queueMicrotask(() => {
        appChild.emitLine({
          version: 4,
          driverId: 'antigravity',
          engineId: 'antigravity',
          operationId: opId,
          runId,
          generation: '1',
          profileId,
          authEpoch: 'epoch-1002-1',
          seq: ++appSeq,
          kind: 'ready',
        })
      })
      return appChild.proc
    },
    async stop() {
      return { remoteStopped: true as const }
    },
  }

  const finance: RemotePoolFinancePort = {
    async admit() {
      const requestId = `req-${randomUUID()}`
      return {
        requestId,
        async bindNativeThread() {
          return null
        },
        async beforeHostStart() {},
        async beforeDispatch() {},
        async terminal(receipt) {
          financeTerminalCalls += 1
          if (opts.settlement === 'unverified') {
            return {
              state: 'pending' as const,
              ...(opts.pendingDiag ?? {}),
            }
          }
          if (opts.settlement) return {
            state: 'pending' as const,
            execution: { requestId, receiptDigest: opts.settlement === 'deferred' ? receipt.receiptDigest : '0'.repeat(64) },
          }
          return { state: 'proven' as const, requestId }
        },
        async abandonUndispatched() {
          return { state: 'proven' as const, requestId }
        },
        async stop() {},
      }
    },
  }

  const relay = new RemotePoolRelay({
    binding,
    keys: keyring,
    host: fakeHostPort,
    spec,
    journalDir,
    finance,
    worker: fakeWorker,
    ...(opts.toolAckTimeoutMs !== undefined ? { toolAckTimeoutMs: opts.toolAckTimeoutMs } : {}),
    ...(opts.authorizeTimeoutMs !== undefined
      ? { observationOptions: { authorizeTimeoutMs: opts.authorizeTimeoutMs } }
      : {}),
  })

  const scope = {
    capability: binding.capability,
    operationId: binding.operationId,
    sessionKey: binding.sessionKey,
    uid: binding.uid,
    containerDbId: binding.containerDbId,
    dockerId: binding.dockerId,
    generation: binding.generation,
    driverId: binding.driverId,
    engineId: binding.engineId,
  }

  const catalog = {
    tools: [
      { name: 'Edit', description: 'Edit file', inputSchema: { type: 'object' } },
      { name: 'Write', description: 'Write file', inputSchema: { type: 'object' } },
      { name: 'Read', description: 'Read file', inputSchema: { type: 'object' } },
    ],
  }

  let lastTurnMeta: { authorityTurnId: string; turnKey: string } | undefined
  let turnCount = 0
  const admitAndDispatch = async (prompt: string) => {
    turnCount += 1
    const now = Date.now()
    const authorityTurnId = createHash('md5').update(`auth-turn-${turnCount}-${randomUUID()}`).digest('hex')
    const turnKey = createHash('sha256').update(`turn:${authorityTurnId}`).digest('hex')
    lastTurnMeta = { authorityTurnId, turnKey }
    const payload: ModelAuthorityPayload = {
      v: 1,
      keyId,
      uid: Number(binding.uid),
      containerId: Number(binding.containerDbId),
      authorityTurnId,
      connectionChallenge: `ch-${turnCount}`,
      canonicalModel,
      engine: 'antigravity',
      executionBackend: remotePoolBackendOf(binding),
      securityEpoch: 1,
      executionRevision: 'rev-1',
      issuedAt: now,
      expiresAt: now + 300_000,
      executionDescriptor: {
        capabilityProfile: {},
        capabilitySchemaVersion: 1,
        contextWindow: 200_000,
        supportsVision: false,
        supportedEfforts: ['medium', 'high'],
      },
    }
    const lease: TurnLease = {
      v: 1,
      keyId,
      uid: Number(binding.uid),
      containerId: Number(binding.containerDbId),
      authorityTurnId,
      connectionChallenge: `ch-${turnCount}`,
      canonicalModel,
      securityEpoch: 1,
      issuedAt: now,
      expiresAt: now + 300_000,
    }
    const authority = encodeAuthorityEnvelope(payload, sign(null, authoritySigningInput(payload), kp.privateKey))
    const leaseEnv = encodeTurnLeaseEnvelope(lease, sign(null, turnLeaseSigningInput(lease), kp.privateKey))
    const admitted = await relay.handleControl('/admit', {
      ...scope,
      authority,
      lease: leaseEnv,
      turnKey,
      catalog,
    })
    await relay.handleControl('/command', {
      ...scope,
      command: {
        kind: 'newTurn',
        commandId: `cmd-turn-${turnCount}`,
        model: upstreamModel,
        prompt,
        nativeSessionId,
      },
    })
    return { seq: Number(admitted.seq), authorityTurnId, turnKey }
  }

  const emitStdout = (
    securityEvents: Array<RemoteSecurityEvent['payload']>,
    controlReplies: RemoteControlReply[] = [],
  ) => {
    const raw = Buffer.from(JSON.stringify({ securityEvents, controlReplies }), 'utf8')
    appChild.emitLine({
      version: 4,
      driverId: 'antigravity',
      engineId: 'antigravity',
      operationId: opId,
      runId,
      generation: '1',
      profileId,
      authEpoch: 'epoch-1002-1',
      seq: ++appSeq,
      kind: 'stdout',
      frameSeq: ++frameSeq,
      frameSha256: createHash('sha256').update(raw).digest('hex'),
      rawB64: raw.toString('base64'),
    })
  }

  const emitToolRequest = (callId: string, name: string, args: Record<string, unknown>) => {
    const seq = ++socketReqSeq
    const wireBody = {
      version: 4,
      driverId: 'antigravity',
      engineId: 'antigravity',
      operationId: opId,
      runId,
      generation: '1',
      profileId,
      authEpoch: 'epoch-1002-1',
      rpcId: seq,
      callId,
      nativeSessionId,
      server: 'ocbridge',
      name,
      arguments: args,
      argsHash: remoteCanonicalSha256(args),
    }
    socketChild.emitLine({
      version: 4,
      driverId: 'antigravity',
      engineId: 'antigravity',
      kind: 'tool-request',
      seq,
      body: Buffer.from(JSON.stringify(wireBody), 'utf8').toString('base64'),
    })
    return seq
  }

  const pollFrames = async (afterSeq: number): Promise<Array<{ seq: number; frame: RemoteRelayedFrame }>> => {
    const res = await relay.handleControl('/poll', { ...scope, afterSeq })
    return (res.frames ?? []) as Array<{ seq: number; frame: RemoteRelayedFrame }>
  }

  const waitForToolNext = async (expectedCallId: string, timeoutMs = 1500): Promise<void> => {
    const deadline = Date.now() + timeoutMs
    while (Date.now() < deadline) {
      const reply = await relay.handleControl('/tool/next', scope)
      const req = reply.request as { callId?: string } | undefined
      if (req?.callId === expectedCallId) return
      await pause(10)
    }
    throw new Error(`Timed out waiting for /tool/next callId=${expectedCallId}`)
  }

  const executeToolRoundtrip = async (
    callId: string,
    name: string,
    args: Record<string, unknown>,
    optsRoundtrip: { readonly sendResult?: boolean; readonly sendAck?: boolean } = {},
  ) => {
    emitStdout([
      {
        kind: 'toolCallObserved',
        phase: 'started',
        callId,
        name,
        arguments: args,
        argsHash: remoteCanonicalSha256(args),
      },
    ])
    emitToolRequest(callId, name, args)
    await waitForToolNext(callId)
    if (optsRoundtrip.sendResult !== false) {
      await relay.handleControl('/tool/result', {
        ...scope,
        callId,
        result: { content: [{ type: 'text', text: `${callId} ok` }], isError: false },
      })
    }
    if (optsRoundtrip.sendAck !== false) {
      await relay.handleControl('/tool/ack', { ...scope, callId })
    }
  }

  const waitForSettled = async (afterSeq: number, timeoutMs = 2000): Promise<RemoteRelayedFrame> => {
    const deadline = Date.now() + timeoutMs
    let cursor = afterSeq
    while (Date.now() < deadline) {
      const frames = await pollFrames(cursor)
      for (const row of frames) {
        cursor = row.seq
        if (row.frame.kind === 'turn_settled') return row.frame
      }
      await pause(15)
    }
    throw new Error(`Timed out waiting for turn_settled (stopped=${relay.stopped}, fenceReason=${relay.fenceReason})`)
  }

  const waitForFence = async (timeoutMs = 2000): Promise<string> => {
    const deadline = Date.now() + timeoutMs
    while (Date.now() < deadline) {
      if (relay.stopped && relay.fenceReason) return relay.fenceReason
      await pause(15)
    }
    throw new Error('Timed out waiting for relay fence')
  }

  const keepAlive = setInterval(() => {}, 25)
  const cleanup = async () => {
    try {
      const stopPromise = relay.stop().catch(() => {})
      if (lastTurnMeta) {
        await relay
          .handleControl('/tool/stopped', {
            ...scope,
            authorityTurnId: lastTurnMeta.authorityTurnId,
            turnKey: lastTurnMeta.turnKey,
          })
          .catch(() => {})
      }
      await stopPromise
    } finally {
      clearInterval(keepAlive)
      rmSync(td, { recursive: true, force: true })
    }
  }

  return {
    relay,
    scope,
    nativeSessionId,
    journalDir,
    admitAndDispatch,
    emitStdout,
    emitToolRequest,
    pollFrames,
    waitForToolNext,
    executeToolRoundtrip,
    waitForSettled,
    waitForFence,
    getFinanceTerminalCalls: () => financeTerminalCalls,
    cleanup,
  }
}

test('verifyObservedToolsAtTerminal & waitRelayToolAcknowledgements enforce executed receipts while tolerating unsubmitted observations', async () => {
  const ackEvents = new EventEmitter()
  const tools = new Map<string, PendingToolState>()
  tools.set('call-ok', makePendingTool({ request: { ...makePendingTool().request, callId: 'call-ok' } }))

  assert.equal(areRelayToolsSettled(tools, 0), true)
  assert.equal(areRelayToolsSettled(tools, 1), false, 'in-flight tool-socket authorization must block settlement')

  const recorded: Array<{ kind: string; value: unknown }> = []
  const reconciled = verifyObservedToolsAtTerminal({
    terminalId: 'term-1',
    observedTurnCallIds: new Set(['call-ok', 'call-cli-skipped']),
    tools,
    pendingToolSocketRequests: 0,
    record: (kind, value) => recorded.push({ kind, value }),
  })
  assert.equal(reconciled.unsubmittedCount, 1)
  assert.deepEqual(reconciled.unsubmittedCallIds, ['call-cli-skipped'])
  assert.equal(recorded.length, 1)
  assert.equal(recorded[0]!.kind, 'unsubmitted-observed-tools')

  // Unacknowledged executed tool MUST still throw REMOTE_TOOL_RECEIPT_UNPROVEN
  const unackedTools = new Map<string, PendingToolState>([
    ['call-unacked', makePendingTool({ acknowledged: false })],
  ])
  assert.throws(
    () =>
      verifyObservedToolsAtTerminal({
        terminalId: 'term-2',
        observedTurnCallIds: new Set(['call-unacked']),
        tools: unackedTools,
        pendingToolSocketRequests: 0,
      }),
    /REMOTE_TOOL_RECEIPT_UNPROVEN/,
  )

  // waitRelayToolAcknowledgements waits until pendingToolSocketRequests drains AND tool is acked
  let pendingReq = 1
  const waitPromise = waitRelayToolAcknowledgements({
    tools: unackedTools,
    acknowledgements: ackEvents,
    isRevoked: () => false,
    getPendingToolSocketRequests: () => pendingReq,
    timeoutMs: 1000,
  })
  let resolved = false
  void waitPromise.then(() => {
    resolved = true
  })
  await pause(25)
  assert.equal(resolved, false)
  pendingReq = 0
  ackEvents.emit('change')
  await pause(25)
  assert.equal(resolved, false, 'must still wait for unacknowledged tool after pending request drains')
  unackedTools.get('call-unacked')!.acknowledged = true
  ackEvents.emit('change')
  await waitPromise
  assert.equal(resolved, true)
})

test('OCV5-1002 regression: mid-turn observed tool never submitted over tool-socket (12-02 Write scenario) settles cleanly with audit record', async () => {
  const h = createRelayTestHarness()
  try {
    const turn1 = await h.admitAndDispatch('implement OCV5-989 remote startup perf optimization')

    // 1. Ordinal 51: Edit succeeds normally
    await h.executeToolRoundtrip('agy_24f293b3cbdd_222', 'Edit', { file_path: '/ws/events.ts' })

    // 2. Ordinal 52: CLI emits toolCallObserved(started) for Write, but rejects/skips locally and NEVER calls tool-socket!
    const truncatedWriteArgs = {
      file_path: '/ws/sshMuxPool.ts',
      content: '/** truncated/rejected before MCP ...',
    }
    h.emitStdout([
      {
        kind: 'toolCallObserved',
        phase: 'started',
        callId: 'agy_24f293b3cbdd_223',
        name: 'Write',
        arguments: truncatedWriteArgs,
        argsHash: remoteCanonicalSha256(truncatedWriteArgs),
      },
    ])

    // 3. Subsequent 130+ tools (represented by 224 + retried Write 227) execute & ack cleanly
    await h.executeToolRoundtrip('agy_24f293b3cbdd_224', 'Edit', { file_path: '/ws/sshTransport.ts' })
    await h.executeToolRoundtrip('agy_24f293b3cbdd_227', 'Write', {
      file_path: '/ws/sshMuxPool.ts',
      content: 'export const sshMuxPool = true\n',
    })

    // 4. Final answer + usage + turnTerminal(success)
    h.emitStdout([
      { kind: 'textDelta', channel: 'answer', delta: 'OCV5-989 completed and verified.' },
      {
        kind: 'usage',
        semanticsId: 'agy-per-turn-v1',
        sampleId: 'u-1',
        scopeId: 'turn-1',
        rawCounters: { input_tokens: 5000, output_tokens: 1200, cache_read_tokens: 4000 },
      },
      { kind: 'turnTerminal', terminalId: 'term-1202', status: 'success' },
    ])

    const settled = await h.waitForSettled(turn1.seq)
    assert.equal(settled.kind, 'turn_settled')
    assert.equal(settled.receipt.nativeStatus, 'success')
    assert.equal(h.relay.stopped, false, `relay must NOT fence; fenceReason=${h.relay.fenceReason}`)
    assert.equal(h.getFinanceTerminalCalls(), 1)

    const journalFiles = readdirSync(h.journalDir)
    assert.equal(
      journalFiles.some((f) => f.endsWith('-fence.json')),
      false,
      'must not write fence journal on clean settlement',
    )
    const auditFile = journalFiles.find((f) => f.endsWith('-unsubmitted-observed-tools.json'))
    assert.ok(auditFile, 'must journal unsubmitted-observed-tools audit record')
    const audit = JSON.parse(readFileSync(join(h.journalDir, auditFile), 'utf8')) as {
      terminalId: string
      observedCount: number
      executedCount: number
      unsubmittedCount: number
      unsubmittedCallIds: string[]
    }
    assert.equal(audit.terminalId, 'term-1202')
    assert.equal(audit.observedCount, 4)
    assert.equal(audit.executedCount, 3)
    assert.equal(audit.unsubmittedCount, 1)
    assert.deepEqual(audit.unsubmittedCallIds, ['agy_24f293b3cbdd_223'])

    // 5. Same warm lane remains healthy for a follow-up turn
    const turn2 = await h.admitAndDispatch('follow-up check')
    await h.executeToolRoundtrip('agy_24f293b3cbdd_500', 'Read', { file_path: '/ws/sshMuxPool.ts' })
    h.emitStdout([
      { kind: 'textDelta', channel: 'answer', delta: 'Still healthy.' },
      {
        kind: 'usage',
        semanticsId: 'agy-per-turn-v1',
        sampleId: 'u-2',
        scopeId: 'turn-2',
        rawCounters: { input_tokens: 100, output_tokens: 20, cache_read_tokens: 0 },
      },
      { kind: 'turnTerminal', terminalId: 'term-1202-2', status: 'success' },
    ])
    const settled2 = await h.waitForSettled(turn2.seq)
    assert.equal(settled2.kind, 'turn_settled')
    assert.equal(h.relay.stopped, false)
    assert.equal(h.getFinanceTerminalCalls(), 2)
  } finally {
    await h.cleanup()
  }
})

test('normal in-flight tool still waits for /tool/ack before settling turn_settled', async () => {
  const h = createRelayTestHarness({ toolAckTimeoutMs: 1500 })
  try {
    const turn = await h.admitAndDispatch('run tool with delayed ack')
    // Execute tool and send /tool/result, but hold /tool/ack
    await h.executeToolRoundtrip(
      'call-delayed-ack-1',
      'Read',
      { file_path: '/ws/a.ts' },
      { sendResult: true, sendAck: false },
    )

    h.emitStdout([
      { kind: 'textDelta', channel: 'answer', delta: 'All done.' },
      {
        kind: 'usage',
        semanticsId: 'agy-per-turn-v1',
        sampleId: 'u-delay-1',
        scopeId: 'turn-delay',
        rawCounters: { input_tokens: 50, output_tokens: 10, cache_read_tokens: 0 },
      },
      { kind: 'turnTerminal', terminalId: 'term-delay-1', status: 'success' },
    ])

    await pause(80)
    const earlyFrames = await h.pollFrames(turn.seq)
    assert.equal(
      earlyFrames.some((r) => r.frame.kind === 'turn_settled'),
      false,
      'must NOT emit turn_settled while executed tool awaits /tool/ack',
    )
    assert.equal(h.getFinanceTerminalCalls(), 0)

    await h.relay.handleControl('/tool/ack', { ...h.scope, callId: 'call-delayed-ack-1' })
    const settled = await h.waitForSettled(turn.seq)
    assert.equal(settled.kind, 'turn_settled')
    assert.equal(h.relay.stopped, false)
    assert.equal(h.getFinanceTerminalCalls(), 1)
  } finally {
    await h.cleanup()
  }
})

test('real violation: submitted tool missing /tool/result or /tool/ack still fails closed with REMOTE_TOOL_RECEIPT_UNPROVEN', async () => {
  const h = createRelayTestHarness({ toolAckTimeoutMs: 120 })
  try {
    await h.admitAndDispatch('run tool whose receipt never arrives')
    // Tool IS submitted over tool-socket and delivered to container, but container never sends /tool/result or /tool/ack
    await h.executeToolRoundtrip(
      'call-lost-receipt-1',
      'Write',
      { file_path: '/ws/broken.ts', content: 'x' },
      { sendResult: false, sendAck: false },
    )

    h.emitStdout([
      {
        kind: 'usage',
        semanticsId: 'agy-per-turn-v1',
        sampleId: 'u-lost-1',
        scopeId: 'turn-lost',
        rawCounters: { input_tokens: 50, output_tokens: 10, cache_read_tokens: 0 },
      },
      { kind: 'turnTerminal', terminalId: 'term-lost-1', status: 'success' },
    ])

    const reason = await h.waitForFence(1500)
    assert.equal(reason, 'REMOTE_TOOL_RECEIPT_UNPROVEN')
    assert.equal(h.getFinanceTerminalCalls(), 0, 'must never settle billing when executed tool receipt is unproven')
  } finally {
    await h.cleanup()
  }
})

test('real security violations: forged tool-request and premature toolCallObserved(completed) still fail closed immediately', async () => {
  // (a) Forged / unobserved tool-request over tool-socket -> REMOTE_TOOL_NOT_OBSERVED
  const hForged = createRelayTestHarness({ authorizeTimeoutMs: 100 })
  try {
    await hForged.admitAndDispatch('forged tool call test')
    hForged.emitToolRequest('call-forged-1', 'Write', { file_path: '/ws/pwn.ts', content: 'bad' })
    const reason = await hForged.waitForFence(1500)
    assert.equal(reason, 'REMOTE_TOOL_NOT_OBSERVED')
    assert.equal(hForged.getFinanceTerminalCalls(), 0)
  } finally {
    await hForged.cleanup()
  }

  // (b) toolCallObserved(completed) without tool-socket receipt -> REMOTE_TOOL_COMPLETED_BEFORE_RESULT
  const hPremature = createRelayTestHarness()
  try {
    await hPremature.admitAndDispatch('premature completion test')
    const args = { file_path: '/ws/fake.ts', content: 'fake' }
    const argsHash = remoteCanonicalSha256(args)
    hPremature.emitStdout([
      { kind: 'toolCallObserved', phase: 'started', callId: 'call-spoofed-complete', name: 'Write', arguments: args, argsHash },
      { kind: 'toolCallObserved', phase: 'completed', callId: 'call-spoofed-complete', name: 'Write', arguments: args, argsHash },
    ])
    const reason = await hPremature.waitForFence(1500)
    assert.equal(reason, 'REMOTE_TOOL_COMPLETED_BEFORE_RESULT')
    assert.equal(hPremature.getFinanceTerminalCalls(), 0)
  } finally {
    await hPremature.cleanup()
  }
})

test('OCV5-1250: SSE settlement releases the drain gate despite a trailing interrupt reply', async () => {
  const h = createRelayTestHarness()
  const server = h.relay.controlServer
  const socket = join(h.journalDir, 'relay.sock')
  try {
    await new Promise<void>((resolve, reject) => {
      server.once('error', reject)
      server.listen(socket, resolve)
    })
    const turn = await h.admitAndDispatch('interrupt during relay cutover')
    const command = { kind: 'interrupt', commandId: 'interrupt-1', nativeSessionId: h.nativeSessionId }
    await h.relay.handleControl('/command', { ...h.scope, command })
    await h.pollFrames(turn.seq)
    assert.equal(h.relay.idle, false, 'an active turn cannot drain even if all frames were read')
    const baseline = async () => Number((await h.relay.handleControl('/baseline', h.scope)).seq)
    const before = await baseline()
    h.emitStdout([
      {
        kind: 'usage', semanticsId: 'agy-per-turn-v1', sampleId: 'u-1', scopeId: 'turn-1',
        rawCounters: { input_tokens: 42, output_tokens: 3, cache_read_tokens: 0 },
      },
      { kind: 'turnTerminal', terminalId: 'term-stop', status: 'interrupted' },
    ])
    h.emitStdout([], [{ commandId: command.commandId, commandKind: 'interrupt', ok: true }])
    const waitForSeq = async (expected: number) => {
      const deadline = Date.now() + 2000
      while ((await baseline()) < expected && Date.now() < deadline) await pause(5)
      assert.equal(await baseline(), expected)
    }
    await waitForSeq(before + 4)
    assert.equal(h.relay.idle, false, 'unserved turn_settled must still block cutover')
    const seen: string[] = []
    await remotePoolStreamRequest('/stream', { ...h.scope, afterSeq: before }, socket, {
      signal: AbortSignal.timeout(3000),
      onEvent(event) {
        if (event.kind === 'frame') seen.push(event.frame.kind)
      },
    })
    assert.deepEqual(seen, ['security', 'security', 'turn_settled'])
    assert.equal(h.getFinanceTerminalCalls(), 1)
    assert.equal(h.relay.idle, true, 'SSE ends at settlement, not at the delayed interrupt reply')

    h.emitStdout([], [{ commandId: 'read-1', commandKind: 'readState', ok: true }])
    await waitForSeq(before + 5)
    assert.equal(h.relay.idle, false, 'other unread output must still block cutover')
    const tail = await h.pollFrames(before + 3)
    assert.deepEqual(tail.map(({ frame }) => frame.kind === 'control_reply' && frame.reply.commandKind),
      ['interrupt', 'readState'], 'poll fallback retains both replies')
    assert.equal(h.relay.idle, true)
  } finally {
    server.close()
    await h.cleanup()
  }
})

for (const settlement of ['deferred', 'unverified', 'conflict'] as const) {
  test('OCV5-1390: relay execution proof vs finance ' + settlement, async () => {
    const h = createRelayTestHarness({ settlement })
    try {
      const turn = await h.admitAndDispatch('finish without replay')
      await h.executeToolRoundtrip('write-once', 'Edit', { file_path: '/ws/once.ts' })
      h.emitStdout([
        { kind: 'usage', semanticsId: 'agy-per-turn-v1', sampleId: 'u-1390', scopeId: 'turn-1390',
          rawCounters: { input_tokens: 50, output_tokens: 10, cache_read_tokens: 0 } },
        { kind: 'turnTerminal', terminalId: 'term-1390', status: 'success' },
      ])
      if (settlement === 'deferred') {
        const frame = await h.waitForSettled(turn.seq)
        assert.equal(frame.kind, 'turn_settled')
        assert.equal(frame.receipt.nativeStatus, 'success')
        assert.equal(frame.outcome.state, 'pending')
        assert.equal(h.relay.fenceReason, undefined)
        assert.ok(readdirSync(h.journalDir).some(f => f.endsWith('-terminal-billing-deferred.json')))
      } else {
        assert.equal(await h.waitForFence(), settlement === 'conflict' ? 'REMOTE_RECEIPT_CONFLICT' : 'REMOTE_BILLING_PENDING')
      }
      assert.equal(h.getFinanceTerminalCalls(), 1)
      assert.ok(!readdirSync(h.journalDir).some(f => f.endsWith('-terminal-proven.json')))
    } finally {
      await h.cleanup()
    }
  })
}

test('OCV5-1389: relay preserves REMOTE_BILLING_PENDING fence code while recording sanitized failureStage & reason', async () => {
  const h = createRelayTestHarness({
    settlement: 'unverified',
    pendingDiag: { failureStage: 'persist_receipt_proof', reason: 'PROOF_COST_OR_LEDGER_MISMATCH' },
  })
  try {
    await h.admitAndDispatch('record billing diagnostic')
    h.emitStdout([
      {
        kind: 'usage',
        semanticsId: 'agy-per-turn-v1',
        sampleId: 'u-1389',
        scopeId: 'turn-1389',
        rawCounters: { input_tokens: 50, output_tokens: 10, cache_read_tokens: 0 },
      },
      { kind: 'turnTerminal', terminalId: 'term-1389', status: 'success' },
    ])
    assert.equal(await h.waitForFence(), 'REMOTE_BILLING_PENDING')
    const files = readdirSync(h.journalDir)
    const pendingFile = files.find((f) => f.endsWith('-terminal-billing-pending.json'))
    const fenceFile = files.find((f) => f.endsWith('-fence.json'))
    assert.ok(pendingFile, 'must record terminal-billing-pending journal entry')
    assert.ok(fenceFile, 'must record fence journal entry')
    const pendingJson = JSON.parse(readFileSync(join(h.journalDir, pendingFile), 'utf8')) as Record<string, unknown>
    assert.equal(pendingJson.failureStage, 'persist_receipt_proof')
    assert.equal(pendingJson.reason, 'PROOF_COST_OR_LEDGER_MISMATCH')
    const fenceJson = JSON.parse(readFileSync(join(h.journalDir, fenceFile), 'utf8')) as Record<string, unknown>
    assert.equal(fenceJson.code, 'REMOTE_BILLING_PENDING')
    assert.equal(fenceJson.subReason, 'persist_receipt_proof:PROOF_COST_OR_LEDGER_MISMATCH')
    assert.equal(fenceJson.detail, 'REMOTE_BILLING_PENDING:persist_receipt_proof:PROOF_COST_OR_LEDGER_MISMATCH')
  } finally {
    await h.cleanup()
  }
})
