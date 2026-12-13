import assert from 'node:assert/strict'
import { createHash, generateKeyPairSync, randomUUID, sign } from 'node:crypto'
import { EventEmitter } from 'node:events'
import { mkdtempSync, mkdirSync, rmSync } from 'node:fs'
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
import type { EngineEvent } from '../../engine/engineEvents.js'
import { cc5ToolNamingNotice, compileCc5ToolCatalog } from '../../execEnv/remoteToolCatalog.js'
import { RemoteContainerLane, type LaneToolHost } from '../containerLane.js'
import { RemoteLaneToolBroker } from '../containerLaneBroker.js'
import type { DriverWorkerClient, DriverWorkerInfo } from '../driverWorkerClient.js'
import { RemoteEngineAdapter } from '../remoteEngineAdapter.js'
import { RemotePoolRelay } from '../relay.js'
import { isConcurrentReadOnlyToolCall } from '../swarmReadOnlyLeasePolicy.js'
import {
  RemoteToolScheduler,
  formatCancelledToolResult,
  inferRemoteToolTerminationReason,
} from '../toolExecutionPool.js'
import type {
  RemotePoolBinding,
  RemotePoolFinancePort,
  RemotePoolHostPort,
  RemotePoolLaneSpec,
} from '../types.js'

const HEX64_A = 'a'.repeat(64)
const HEX64_B = 'b'.repeat(64)
const HEX64_C = 'c'.repeat(64)

function deferred<T = void>() {
  let resolve!: (value: T | PromiseLike<T>) => void
  let reject!: (reason?: unknown) => void
  const promise = new Promise<T>((res, rej) => {
    resolve = res
    reject = rej
  })
  return { promise, resolve, reject }
}

function makeFakeChild(): {
  readonly proc: ChildProcessWithoutNullStreams
  readonly emitLine: (row: unknown) => void
  readonly writtenLines: () => Array<Record<string, unknown>>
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
  const lines: Array<Record<string, unknown>> = []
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
        lines.push(parsed)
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
    writtenLines: () => lines,
    onWritten: (fn) => {
      listeners.push(fn)
    },
  }
}

test('isConcurrentReadOnlyToolCall and cc5ToolNamingNotice classify read-only, shell, and oc_bash correctly', () => {
  assert.equal(isConcurrentReadOnlyToolCall('Read', { file_path: '/tmp/a' }), true)
  assert.equal(isConcurrentReadOnlyToolCall('Grep', { pattern: 'foo' }), true)
  assert.equal(isConcurrentReadOnlyToolCall('Glob', { pattern: '*.ts' }), true)
  assert.equal(isConcurrentReadOnlyToolCall('SearchExtraTools', { query: 'skill_view' }), true)
  assert.equal(
    isConcurrentReadOnlyToolCall('ExecuteExtraTool', {
      tool_name: 'mcp__openclaude-memory__skill_view',
      params: { name: 'demo' },
    }),
    true,
  )
  assert.equal(
    isConcurrentReadOnlyToolCall('ExecuteExtraTool', {
      tool_name: 'mcp__openclaude-memory__oc_bash',
      params: { command: 'sleep 10' },
    }),
    false,
  )
  assert.equal(isConcurrentReadOnlyToolCall('Bash', { command: 'echo hi' }), false)
  assert.equal(isConcurrentReadOnlyToolCall('Write', { file_path: '/tmp/a', content: 'x' }), false)
  assert.equal(isConcurrentReadOnlyToolCall('Edit', { file_path: '/tmp/a' }), false)
  assert.equal(isConcurrentReadOnlyToolCall('AskUserQuestion', { questions: [] }), false)
  assert.equal(isConcurrentReadOnlyToolCall('mcp__openclaude-memory__oc_bash', { command: 'pwd' }), false)

  const catalog = compileCc5ToolCatalog([
    { name: 'Bash', description: 'Run shell', inputSchema: { type: 'object' } },
    { name: 'Read', description: 'Read file', inputSchema: { type: 'object' } },
    { name: 'mcp__openclaude-memory__oc_bash', description: 'Resumable bash', inputSchema: { type: 'object' } },
  ])
  const notice = cc5ToolNamingNotice(catalog, '/tmp')
  assert.match(notice, /mcp__openclaude-memory__oc_bash/)
  assert.match(notice, /job_id/)
  assert.doesNotMatch(notice, /For Swarm coordination/)

  const swarmCatalog = compileCc5ToolCatalog([
    { name: 'Bash', description: 'Run shell', inputSchema: { type: 'object' } },
    { name: 'mcp__openclaude-memory__swarm', description: 'Manage swarm', inputSchema: { type: 'object' } },
    { name: 'mcp__openclaude-memory__post_message', description: 'Post board', inputSchema: { type: 'object' } },
    { name: 'mcp__openclaude-memory__read_board', description: 'Read board', inputSchema: { type: 'object' } },
    { name: 'mcp__openclaude-memory__swarm_wait', description: 'Wait swarm', inputSchema: { type: 'object' } },
  ])
  const swarmNotice = cc5ToolNamingNotice(swarmCatalog, '/tmp')
  assert.match(swarmNotice, /For Swarm coordination/)
  assert.match(swarmNotice, /swarm → mcp__ocbridge__mcp__openclaude-memory__swarm/)
  assert.match(swarmNotice, /NEVER call built-in\/native "swarm"/)
})

test('RemoteToolScheduler bypasses head-of-line blocking for read-only tools, serializes mutating FIFO, and tracks queue/exec timing & cancellation', async () => {
  let now = 1_000
  const scheduler = new RemoteToolScheduler({ maxReadOnly: 4, clock: () => now })
  const turnAbort = new AbortController()
  const bashGate = deferred<string>()
  const order: string[] = []

  const bashRun = scheduler.run({
    callId: 'bash-1',
    readOnlyConcurrent: false,
    parentSignal: turnAbort.signal,
    execute: async () => {
      order.push('bash-1:start')
      const res = await bashGate.promise
      order.push('bash-1:end')
      return res
    },
  })

  await Promise.resolve()
  now = 1_050

  // Concurrent read-only tool starts and finishes immediately while bash-1 is still blocked.
  const readRun = scheduler.run({
    callId: 'read-1',
    readOnlyConcurrent: true,
    parentSignal: turnAbort.signal,
    execute: async () => {
      order.push('read-1:start')
      now += 25
      order.push('read-1:end')
      return 'read-ok'
    },
  })

  // Second mutating tool queues behind bash-1.
  const writeRun = scheduler.run({
    callId: 'write-1',
    readOnlyConcurrent: false,
    parentSignal: turnAbort.signal,
    execute: async () => {
      order.push('write-1:start')
      now += 40
      order.push('write-1:end')
      return 'write-ok'
    },
  })

  // Third mutating tool gets cancelled while queued before ever starting.
  const cancelledQueuedRun = scheduler.run({
    callId: 'write-2-cancel',
    readOnlyConcurrent: false,
    parentSignal: turnAbort.signal,
    execute: async () => {
      order.push('write-2-cancel:SHOULD_NOT_RUN')
      return 'never'
    },
  })

  const readRes = await readRun
  assert.equal(readRes.kind, 'ok')
  if (readRes.kind === 'ok') {
    assert.equal(readRes.value, 'read-ok')
    assert.equal(readRes.queueMs, 0)
    assert.equal(readRes.execMs, 25)
  }

  now = 1_200
  assert.equal(scheduler.cancel('write-2-cancel', 'client_timeout'), true)
  const queuedCancelRes = await cancelledQueuedRun
  assert.equal(queuedCancelRes.kind, 'cancelled')
  if (queuedCancelRes.kind === 'cancelled') {
    assert.equal(queuedCancelRes.reason, 'client_timeout')
    assert.equal(queuedCancelRes.queueMs, 125)
    assert.equal(queuedCancelRes.execMs, 0)
  }

  now = 1_500
  bashGate.resolve('bash-ok')
  const [bashRes, writeRes] = await Promise.all([bashRun, writeRun])
  assert.equal(bashRes.kind, 'ok')
  assert.equal(writeRes.kind, 'ok')
  if (bashRes.kind === 'ok') {
    assert.equal(bashRes.queueMs, 0)
    assert.equal(bashRes.execMs, 500)
  }
  if (writeRes.kind === 'ok') {
    assert.equal(writeRes.queueMs, 425)
    assert.equal(writeRes.execMs, 40)
  }

  assert.deepEqual(order, [
    'bash-1:start',
    'read-1:start',
    'read-1:end',
    'bash-1:end',
    'write-1:start',
    'write-1:end',
  ])

  const formatted = formatCancelledToolResult('Bash', 'mcp_timeout', { queueMs: 10, execMs: 180000 })
  assert.equal(formatted.isError, true)
  assert.equal(inferRemoteToolTerminationReason(formatted, 'mcp_timeout'), 'timeout')
})

test('RemoteLaneToolBroker cooperative cancelCall aborts only the target call when host.cancel is supported without closing host', async () => {
  const cancelled: Array<{ toolUseId: string; reason?: string }> = []
  let closeCount = 0
  let resetCount = 0
  const bashReject = deferred<never>()
  const host: LaneToolHost = {
    async tools() {
      return [
        { name: 'Bash', description: 'Run shell', inputSchema: { type: 'object' } },
        { name: 'Read', description: 'Read file', inputSchema: { type: 'object' } },
      ]
    },
    cancel(toolUseId: string, reason?: string) {
      cancelled.push({ toolUseId, reason })
      if (toolUseId === 'call-bash') {
        bashReject.reject(new Error('CC5_TOOLHOST_CALL_CANCELLED'))
        return true
      }
      return false
    },
    async execute(name, _args, id, opts) {
      if (name === 'Bash') {
        if (opts?.signal?.aborted) throw new Error('CC5_TOOLHOST_CALL_CANCELLED')
        return await bashReject.promise
      }
      return { content: [{ type: 'text', text: `ok:${id.toolUseId}` }], isError: false }
    },
    async close() {
      closeCount += 1
    },
  }

  const broker = new RemoteLaneToolBroker({
    operationId: '11111111-1111-4111-8111-111111111111',
    sessionKey: 'agent:main:webchat:dm:broker-coop-cancel',
    onHostResetNeeded: () => {
      resetCount += 1
    },
  })

  try {
    const bashController = new AbortController()
    const bashPromise = broker.executeHostTool({
      host,
      clientToolName: 'Bash',
      arguments: { command: 'sleep 300' },
      callId: 'call-bash',
      authorityTurnId: 'turn-1',
      turnKey: HEX64_A,
      nativeSessionUuid: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
      readOnly: false,
      signal: bashController.signal,
    })

    // Concurrent Read runs while Bash is active.
    const readRes = await broker.executeHostTool({
      host,
      clientToolName: 'Read',
      arguments: { file_path: '/tmp/file.txt' },
      callId: 'call-read',
      authorityTurnId: 'turn-1',
      turnKey: HEX64_A,
      nativeSessionUuid: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
      readOnly: false,
    })
    assert.equal(readRes.isError, false)
    assert.match(JSON.stringify(readRes.content), /ok:call-read/)

    // Abort only call-bash via signal -> cooperative cancelCall -> host.cancel called, host NOT closed!
    bashController.abort(new Error('client_timeout'))
    const bashResult = await bashPromise
    assert.equal(bashResult.isError, true, 'cancelled tool must return isError=true')
    assert.match(JSON.stringify(bashResult.content), /client_timeout/)
    assert.equal(closeCount, 0, 'cooperative host.cancel must keep live host open')
    assert.equal(resetCount, 0, 'cooperative host.cancel must not force host reset')
    assert.ok(cancelled.some((c) => c.toolUseId === 'call-bash'))

    // Follow-up Read on the SAME host succeeds cleanly.
    const followUp = await broker.executeHostTool({
      host,
      clientToolName: 'Read',
      arguments: { file_path: '/tmp/after.txt' },
      callId: 'call-read-2',
      authorityTurnId: 'turn-1',
      turnKey: HEX64_A,
      nativeSessionUuid: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
      readOnly: false,
    })
    assert.equal(followUp.isError, false)
    assert.match(JSON.stringify(followUp.content), /ok:call-read-2/)
  } finally {
    broker.dispose('test_done')
  }
})

test('RemotePoolRelay + RemoteContainerLane + RemoteEngineAdapter: concurrent read-only tools bypass 300s Bash and SSH tool-cancel aborts in-flight call cleanly with honest error & timing', async () => {
  const td = mkdtempSync(join(tmpdir(), 'oc-remote-cancel-e2e-'))
  const journalDir = join(td, 'journal')
  const execRoot = join(td, 'exec')
  mkdirSync(journalDir, { recursive: true, mode: 0o700 })
  mkdirSync(execRoot, { recursive: true, mode: 0o700 })

  const kp = generateKeyPairSync('ed25519')
  const keyId = 'v4-test'
  const pubRaw = kp.publicKey.export({ type: 'spki', format: 'der' }).subarray(-32)
  const keyring: AuthorityKeyring = new Map([[keyId, new Uint8Array(pubRaw)]])

  const opId = '44444444-4444-4444-8444-444444444444'
  const runId = '66666666-6666-4666-8666-666666666666'
  const profileId = '55555555-5555-4555-8555-555555555555'
  const sessionKey = 'agent:main:webchat:dm:ocv5_978_cancel_e2e'
  const nativeSessionId = 'native-sess-ocv5-978'

  const binding: RemotePoolBinding = Object.freeze({
    version: REMOTE_DRIVER_PROTOCOL_VERSION,
    backendKind: REMOTE_DRIVER_BACKEND,
    operationId: opId,
    runId,
    uid: '3',
    containerDbId: '7',
    dockerId: 'd'.repeat(64),
    sessionKey,
    canonicalModel: 'antigravity-gemini-4-carbon-remote',
    upstreamModel: 'gemini-4-carbon-medium',
    driverId: 'antigravity',
    engineId: 'antigravity',
    authorityEngine: 'antigravity',
    driverVersion: '1.0.0',
    driverDigest: HEX64_A,
    coreDigest: HEX64_B,
    probeFingerprint: HEX64_C,
    manifestSha256: HEX64_A,
    generation: '1',
    profileId,
    authEpoch: 'epoch-978-1',
    capability: HEX64_B,
    expiresAt: Date.now() + 600_000,
  })

  const spec: RemotePoolLaneSpec = {
    manifest: {
      version: 4,
      driverId: 'antigravity',
      engineId: 'antigravity',
      operationId: opId,
      runId,
      generation: '1',
      profileId,
      authEpoch: 'epoch-978-1',
      model: 'gemini-4-carbon-medium',
      root: join(td, 'remote-root'),
    },
    node: { host: '127.0.0.1', user: 'test' },
  } as unknown as RemotePoolLaneSpec

  const driverInfo: DriverWorkerInfo = {
    driverId: 'antigravity',
    engineId: 'antigravity',
    authorityEngine: 'antigravity',
    driverVersion: '1.0.0',
    driverDigest: HEX64_A,
    coreDigest: HEX64_B,
    usagePolicy: {
      semanticsId: 'agy-per-turn-v1',
      mode: 'per_turn',
      inputField: 'input_tokens',
      outputField: 'output_tokens',
      cacheReadField: 'cache_read_input_tokens',
      cacheWriteField: 'cache_creation_input_tokens',
      inputIncludesCacheRead: false,
      outputIncludesReasoning: false,
      allowCacheWrite: true,
    },
    meta: {},
  }

  const fakeWorker = {
    async info() {
      return driverInfo
    },
    async encode(_driverId: string, cmd: RemoteDriverCommand, state: Record<string, unknown>) {
      if (cmd.kind === 'initialize') {
        return {
          lines: [JSON.stringify(cmd)],
          nextNativeState: state,
          immediateControlReplies: [{ commandId: cmd.commandId, commandKind: 'initialize', ok: true } as RemoteControlReply],
        }
      }
      if (cmd.kind === 'resume') {
        return {
          lines: [JSON.stringify(cmd)],
          nextNativeState: { ...state, sessionId: nativeSessionId },
          immediateControlReplies: [
            { commandId: cmd.commandId, commandKind: 'resume', ok: true, nativeSessionId } as RemoteControlReply,
          ],
        }
      }
      return {
        lines: [JSON.stringify(cmd)],
        nextNativeState: state,
        immediateControlReplies: [
          { commandId: cmd.commandId, commandKind: cmd.kind, ok: true, nativeTurnId: 'nt-1' } as RemoteControlReply,
        ],
      }
    },
    async decode(
      _driverId: string,
      input: {
        rawBytes: Buffer
        nativeState: Record<string, unknown>
        envelope: Record<string, unknown>
        eventSeqStart: number
      },
    ) {
      const msg = JSON.parse(input.rawBytes.toString('utf8')) as {
        securityEvents?: Array<Record<string, unknown>>
      }
      let seq = input.eventSeqStart
      const securityEvents: RemoteSecurityEvent[] = (msg.securityEvents ?? []).map((payload) => {
        const curSeq = seq++
        return {
          protocolVersion: REMOTE_DRIVER_PROTOCOL_VERSION,
          operationId: opId,
          generation: '1',
          profileId,
          authEpoch: 'epoch-978-1',
          authorityTurnId: String(input.envelope.authorityTurnId),
          nativeSessionId,
          seq: curSeq,
          driverId: 'antigravity',
          driverVersion: '1.0.0',
          rawFrameRef: { channel: 'native', frameSeq: curSeq, sha256: HEX64_A },
          payload,
        }
      }) as unknown as RemoteSecurityEvent[]
      return {
        securityEvents,
        presentation: [],
        controlReplies: [],
        nextNativeState: input.nativeState,
      }
    },
    async close() {},
  } as unknown as DriverWorkerClient

  const socketChild = makeFakeChild()
  const appChild = makeFakeChild()
  let appSeq = 0
  let frameSeq = 0
  const emitAppStdout = (securityEvents: Array<Record<string, unknown>>) => {
    const raw = Buffer.from(JSON.stringify({ securityEvents }), 'utf8')
    appChild.emitLine({
      version: 4,
      driverId: 'antigravity',
      engineId: 'antigravity',
      operationId: opId,
      runId,
      generation: '1',
      profileId,
      authEpoch: 'epoch-978-1',
      seq: ++appSeq,
      kind: 'stdout',
      frameSeq: ++frameSeq,
      frameSha256: createHash('sha256').update(raw).digest('hex'),
      rawB64: raw.toString('base64'),
    })
  }
  const emitToolRequest = (seq: number, callId: string, name: string, args: Record<string, unknown>) => {
    const wireBody = {
      version: 4,
      driverId: 'antigravity',
      engineId: 'antigravity',
      operationId: opId,
      runId,
      generation: '1',
      profileId,
      authEpoch: 'epoch-978-1',
      rpcId: seq,
      callId,
      nativeSessionId,
      server: 'ocbridge',
      name,
      arguments: args,
      argsHash: remoteCanonicalSha256(args),
    }
    const bodyB64 = Buffer.from(JSON.stringify(wireBody), 'utf8').toString('base64')
    socketChild.emitLine({
      version: 4,
      driverId: 'antigravity',
      engineId: 'antigravity',
      kind: 'tool-request',
      seq,
      body: bodyB64,
    })
  }

  const toolResponsesBySeq = new Map<number, { status: number; body: Record<string, unknown> }>()
  const responseWaiters = new Map<number, () => void>()
  const waitResponseSeq = (seq: number) =>
    new Promise<void>((resolve) => {
      if (toolResponsesBySeq.has(seq)) resolve()
      else responseWaiters.set(seq, resolve)
    })

  socketChild.onWritten((row) => {
    if (row.kind === 'tool-response' && typeof row.seq === 'number' && typeof row.body === 'string') {
      const parsed = JSON.parse(Buffer.from(row.body, 'base64').toString('utf8')) as Record<string, unknown>
      toolResponsesBySeq.set(row.seq, { status: Number(row.status), body: parsed })
      responseWaiters.get(row.seq)?.()
      responseWaiters.delete(row.seq)
    }
  })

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
          authEpoch: 'epoch-978-1',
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
        async terminal() {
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
  })

  const bashStarted = deferred<void>()
  const hostCancelledCalls: Array<{ toolUseId: string; reason?: string }> = []
  let hostClosed = false
  const bashAbortGate = deferred<never>()

  const fakeToolHost: LaneToolHost = {
    async tools() {
      return [
        { name: 'Bash', description: 'Run shell', inputSchema: { type: 'object' } },
        { name: 'Read', description: 'Read file', inputSchema: { type: 'object' } },
        { name: 'ExecuteExtraTool', description: 'Run extra tool', inputSchema: { type: 'object' } },
      ]
    },
    cancel(toolUseId: string, reason?: string) {
      hostCancelledCalls.push({ toolUseId, reason })
      if (toolUseId === 'call-bash-1') {
        bashAbortGate.reject(new Error('CC5_TOOLHOST_CALL_CANCELLED'))
        return true
      }
      return false
    },
    async execute(name, args, id, opts) {
      if (name === 'Bash') {
        bashStarted.resolve()
        if (opts?.signal?.aborted) throw new Error('CC5_TOOLHOST_CALL_CANCELLED')
        opts?.signal?.addEventListener(
          'abort',
          () => bashAbortGate.reject(new Error('CC5_TOOLHOST_CALL_CANCELLED')),
          { once: true },
        )
        return await bashAbortGate.promise
      }
      return {
        content: [{ type: 'text', text: `${name}:${id.toolUseId}:${JSON.stringify(args)}` }],
        isError: false,
      }
    },
    async close() {
      hostClosed = true
    },
  }

  const adapter = new RemoteEngineAdapter(
    {
      agentId: 'main',
      agentBaseDir: td,
      sessionKey,
      model: binding.canonicalModel,
      config: { auth: {}, gateway: { port: 18790, accessToken: 'test-token' }, mcpServers: [] } as never,
      executionBackend: {
        kind: REMOTE_DRIVER_BACKEND,
        version: REMOTE_DRIVER_PROTOCOL_VERSION,
        sessionKey,
        operationId: opId,
        driverId: 'antigravity',
        engineId: 'antigravity',
        authorityEngine: 'antigravity',
        driverVersion: '1.0.0',
        generation: '1',
        profileId,
        authEpoch: binding.authEpoch,
      },
    },
    {
      binding,
      keyring,
      executionRoot: execRoot,
      call: (path, body) => relay.handleControl(path, body),
      platformPrompt: 'test prompt',
      hostFactory: () => fakeToolHost,
      toolContextFactory: async () => ({
        profile: { cwd: td, mcpConfigPath: null, settingsPath: null, disallowedTools: [] },
        env: { PATH: '/usr/bin:/bin' },
        platformPrompt: 'test prompt',
        cleanup: () => {},
      }),
    },
  )

  // Drive remote driver behavior once newTurn is received on app stdin.
  const newTurnReceived = deferred<void>()
  appChild.onWritten((row) => {
    if (row.kind === 'command' && (row.command as { kind?: string })?.kind === 'newTurn') {
      newTurnReceived.resolve()
    }
  })

  const authorityTurnId = createHash('md5').update('ocv5-978-turn-1').digest('hex')
  const requestId = createHash('md5').update(`req-${authorityTurnId}`).digest('hex')
  const turnKey = HEX64_C
  const now = Date.now()
  const executionBackend = {
    kind: REMOTE_DRIVER_BACKEND,
    version: REMOTE_DRIVER_PROTOCOL_VERSION,
    sessionKey,
    operationId: opId,
    driverId: 'antigravity',
    engineId: 'antigravity',
    authorityEngine: 'antigravity' as const,
    driverVersion: '1.0.0',
    generation: '1',
    profileId,
    authEpoch: binding.authEpoch,
  }
  const payload: ModelAuthorityPayload = {
    v: 1,
    keyId,
    uid: Number(binding.uid),
    containerId: Number(binding.containerDbId),
    authorityTurnId,
    connectionChallenge: 'challenge-978-1',
    canonicalModel: binding.canonicalModel,
    engine: 'antigravity',
    executionBackend,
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
  const authorityEnvelope = encodeAuthorityEnvelope(payload, sign(null, authoritySigningInput(payload), kp.privateKey))
  const lease: TurnLease = {
    v: 1,
    keyId,
    uid: Number(binding.uid),
    containerId: Number(binding.containerDbId),
    authorityTurnId,
    connectionChallenge: 'challenge-978-1',
    canonicalModel: binding.canonicalModel,
    securityEpoch: 1,
    issuedAt: now,
    expiresAt: now + 300_000,
  }
  const leaseEnvelope = encodeTurnLeaseEnvelope(lease, sign(null, turnLeaseSigningInput(lease), kp.privateKey))

  const events: EngineEvent[] = []
  const adapterErrors: Error[] = []
  adapter.on('error', (err) => {
    const e = err instanceof Error ? err : new Error(String(err))
    adapterErrors.push(e)
    bashStarted.reject(e)
    newTurnReceived.reject(e)
  })
  const run = adapter.submitTurn({
    input: 'run long bash, read file concurrently, and cancel bash on timeout',
    requestId,
    turnKey,
    modelAuthority: {
      authorityEnvelope,
      leaseEnvelope,
      executionDescriptor: {
        executionBackend,
        canonicalModel: binding.canonicalModel,
        contextWindow: 200_000,
        capabilityZero: false,
        supportsThinking: false,
        supportsVision: false,
        supportedEfforts: ['medium', 'high'],
      },
    },
    toolUseIdToName: new Map(),
    sessionTotals: { turns: 0, totalCostUSD: 0 },
    onEvent: (ev: EngineEvent) => events.push(ev),
  } as never)

  const keepAlive = setInterval(() => {}, 50)
  try {
    await run.submitted
    await newTurnReceived.promise

    const bashArgs = { command: 'sleep 300' }
    const readArgs = { file_path: '/tmp/readme.md' }
    const extraArgs = { tool_name: 'mcp__openclaude-memory__skill_view', params: { name: 'demo' } }

    // 1. Emit started observations + tool requests for Bash (#1), Read (#2), ExecuteExtraTool(skill_view) (#3).
    emitAppStdout([
      {
        kind: 'toolCallObserved',
        phase: 'started',
        callId: 'call-bash-1',
        name: 'Bash',
        arguments: bashArgs,
        argsHash: remoteCanonicalSha256(bashArgs),
      },
      {
        kind: 'toolCallObserved',
        phase: 'started',
        callId: 'call-read-2',
        name: 'Read',
        arguments: readArgs,
        argsHash: remoteCanonicalSha256(readArgs),
      },
      {
        kind: 'toolCallObserved',
        phase: 'started',
        callId: 'call-skill-3',
        name: 'ExecuteExtraTool',
        arguments: extraArgs,
        argsHash: remoteCanonicalSha256(extraArgs),
      },
    ])
    emitToolRequest(1, 'call-bash-1', 'Bash', bashArgs)
    await bashStarted.promise

    // While Bash #1 is blocked in-flight, send Read #2 and ExecuteExtraTool(skill_view) #3!
    emitToolRequest(2, 'call-read-2', 'Read', readArgs)
    emitToolRequest(3, 'call-skill-3', 'ExecuteExtraTool', extraArgs)

    // Both read-only calls MUST complete BEFORE Bash #1 is cancelled/resolved!
    await Promise.all([waitResponseSeq(2), waitResponseSeq(3)])
    assert.equal(toolResponsesBySeq.has(1), false, 'Bash #1 must still be running while read-only #2 and #3 complete')
    assert.equal((toolResponsesBySeq.get(2)!.body.result as { isError: boolean }).isError, false)
    assert.equal((toolResponsesBySeq.get(3)!.body.result as { isError: boolean }).isError, false)

    emitAppStdout([
      { kind: 'toolCallObserved', phase: 'completed', callId: 'call-read-2', name: 'Read', arguments: readArgs, argsHash: remoteCanonicalSha256(readArgs) },
      { kind: 'toolCallObserved', phase: 'completed', callId: 'call-skill-3', name: 'ExecuteExtraTool', arguments: extraArgs, argsHash: remoteCanonicalSha256(extraArgs) },
    ])

    // 2. Simulate remote MCP client timeout: toolCallObserved(completed) races slightly BEFORE tool-cancel arrives over SSH!
    emitAppStdout([
      {
        kind: 'toolCallObserved',
        phase: 'completed',
        callId: 'call-bash-1',
        name: 'Bash',
        arguments: bashArgs,
        argsHash: remoteCanonicalSha256(bashArgs),
      },
    ])
    setTimeout(() => {
      socketChild.emitLine({
        version: 4,
        driverId: 'antigravity',
        engineId: 'antigravity',
        kind: 'tool-cancel',
        targetSeq: 1,
        callId: 'call-bash-1',
        reason: 'mcp_client_timeout',
      })
    }, 20)

    // Container must abort call-bash-1 via host.cancel and send tool-response seq=1 with isError=true!
    await waitResponseSeq(1)
    const bashResp = toolResponsesBySeq.get(1)!.body.result as {
      isError: boolean
      content: Array<{ type: string; text: string }>
    }
    assert.equal(bashResp.isError, true, 'cancelled remote tool must return isError=true')
    assert.match(bashResp.content[0]!.text, /tool cancelled.*mcp_client_timeout/i)
    assert.ok(hostCancelledCalls.some((c) => c.toolUseId === 'call-bash-1'))
    assert.equal(hostClosed, false, 'per-call cancel must not tear down tool host')

    // 3. Emit usage + answer + turnTerminal(success); relay settles cleanly with zero fence!
    emitAppStdout([
      { kind: 'textDelta', channel: 'answer', delta: 'Read completed; bash timed out.' },
      {
        kind: 'usage',
        semanticsId: 'agy-per-turn-v1',
        sampleId: 'u-1',
        scopeId: 'turn-1',
        rawCounters: {
          input_tokens: 100,
          output_tokens: 20,
          cache_read_input_tokens: 0,
          cache_creation_input_tokens: 0,
        },
      },
      { kind: 'turnTerminal', terminalId: 'term-1', status: 'success' },
    ])

    const summary = await run.summary
    assert.ok(summary, 'turn must settle cleanly instead of fencing')
    assert.equal(relay.stopped, false, `relay must remain healthy, fenceReason=${relay.fenceReason}`)
    assert.equal(summary.isError, false)

    const bashEntry = summary.tools.find((t) => t.toolUseId === 'call-bash-1')
    assert.ok(bashEntry, 'Bash tool entry must exist in TurnSummary')
    assert.equal(bashEntry.isError, true, 'cancelled Bash must NEVER be recorded as green success')
    assert.equal(bashEntry.terminationReason, 'timeout')
    assert.equal(typeof bashEntry.queueDurationMs, 'number')
    assert.equal(typeof bashEntry.execDurationMs, 'number')

    const readEntry = summary.tools.find((t) => t.toolUseId === 'call-read-2')
    assert.ok(readEntry)
    assert.equal(readEntry.isError, false)
    assert.equal(typeof readEntry.queueDurationMs, 'number')
    assert.equal(typeof readEntry.execDurationMs, 'number')

    const bashDetected = events.find(
      (e) => e.kind === 'tool_result_detected' && e.result.toolUseId === 'call-bash-1',
    )
    assert.ok(bashDetected && bashDetected.kind === 'tool_result_detected')
    assert.equal(bashDetected.result.isError, true)
    assert.equal(bashDetected.result.terminationReason, 'timeout')
    assert.equal(typeof bashDetected.result.queueDurationMs, 'number')
    assert.equal(typeof bashDetected.result.execDurationMs, 'number')
  } finally {
    clearInterval(keepAlive)
    await adapter.shutdown().catch(() => {})
    await relay.stop().catch(() => {})
    rmSync(td, { recursive: true, force: true })
  }
})
