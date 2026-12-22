import * as assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import { createServer } from 'node:http'
import { afterEach, describe, it } from 'node:test'
import { OutboundError } from '@openclaude/protocol'
import { Value } from '@sinclair/typebox/value'
import { WebSocket, WebSocketServer } from 'ws'
import {
  clearSessionAutoCompactState,
  maybeAutoCompactAfterTurn,
  recordSessionContextWatermark,
} from '../sessionAutoCompact.js'
import {
  clearPendingCheckpoint,
  isSessionCompacting,
  markCheckpointTurnOutcome,
  peekPendingCheckpoint,
} from '../sessionCheckpointStore.js'
import { type SessionLifecycleHost, compactSession } from '../sessionLifecycle.js'
import { type SessionSubmitHost, submit } from '../sessionSubmit.js'
import type { AgentSession } from '../sessionTypes.js'
import { type WsConnectionHost, handleWsConnection } from '../wsConnection.js'

const cleanupKeys: string[] = []

afterEach(() => {
  while (cleanupKeys.length > 0) {
    const key = cleanupKeys.pop()!
    clearSessionAutoCompactState(key)
    clearPendingCheckpoint(key)
  }
})

function makeFakeSession(overrides?: Partial<AgentSession>): AgentSession {
  const key =
    overrides?.sessionKey ??
    `agent:main:webchat:dm:ocv5-1536-${Date.now()}-${Math.random().toString(16).slice(2, 8)}`
  cleanupKeys.push(key)
  const runner = Object.assign(new EventEmitter(), {
    engineId: overrides?.providerTag ?? 'antigravity',
    isRunning: true,
    capabilities: {
      billingMode: 'external' as const,
      supportsEffort: true,
      resumeKind: 'antigravity-session' as const,
      needsServerRequestId: true,
      historyMode: 'native-resume' as const,
      permissionModel: 'forced-unattended' as const,
      emitsCallUsage: false,
      emitsToolInputDeltas: false,
      supportsNativeCompact: false,
      multimodalInput: 'text-only' as const,
    },
    shutdown: async () => {},
    clearSessionId: () => {},
  })
  return {
    sessionKey: key,
    agentId: 'main',
    channel: 'webchat',
    peerId: key.split(':').pop() ?? 'peer-1',
    userId: 'u1',
    providerTag: 'antigravity',
    runner: runner as unknown as AgentSession['runner'],
    ccbSessionId: 'native-123',
    totalInputTokens: 42_000,
    totalOutputTokens: 4_000,
    turns: 3,
    lock: Promise.resolve(),
    toolUseIdToName: new Map(),
    _activeTurnCount: 0,
    _activeClientTurnCount: 0,
    _idleInternalTurns: 0,
    ...overrides,
  } as unknown as AgentSession
}

function makeLifecycleHost(session: AgentSession): SessionLifecycleHost {
  return {
    sessions: new Map([[session.sessionKey, session]]),
    _resumeMap: new Map([[session.sessionKey, 'native-123']]),
    _resumeMapTimestamps: new Map(),
    _resumeMapProvider: new Map(),
    _resumeMapLastCost: new Map(),
    _resumeMapCostImprecise: new Map(),
    _resumeMapHistory: new Map(),
    _saveResumeMap: () => {},
    submit: async () => {},
  } as unknown as SessionLifecycleHost
}

function makeSubmitHost(
  session: AgentSession,
  runOneTurnImpl: (s: AgentSession, payload: unknown) => Promise<void>,
): SessionSubmitHost {
  return {
    sessions: new Map([[session.sessionKey, session]]),
    _resumeMap: new Map(),
    _resumeMapTimestamps: new Map(),
    _resumeMapProvider: new Map(),
    _resumeMapLastCost: new Map(),
    _resumeMapCostImprecise: new Map(),
    _resumeMapHistory: new Map(),
    _promptQueueExecutions: new Set(),
    _promptQueueExecutionKeys: new Set(),
    _promptQueueDispatchFences: new Set(),
    _saveResumeMap: () => {},
    awaitResumeMapFlush: async () => {},
    _cursorWorkspacePathForSession: () => '/tmp',
    _ccbJsonlExists: () => true,
    isRuntimeRecycleDraining: () => false,
    _ownsPromptQueueExecutionFence: () => true,
    applyIdleResetIfRequested: async () => {},
    _resolveDurableResumeId: () => undefined,
    _resumeIdFor: () => undefined,
    _trackPersistence: () => {},
    runOneTurnWithRetry: async (s: AgentSession, payload: unknown) => {
      await runOneTurnImpl(s, payload)
    },
    getOrCreate: async () => session,
  } as unknown as SessionSubmitHost
}

describe('OCV5-1536: auto-compaction wait in submit() and structured WS unhandled outbound.error', () => {
  it('(a) submit() waits for in-flight maybeAutoCompactAfterTurn (mode: auto), enters runner, and consumes the new checkpoint', async () => {
    const session = makeFakeSession()
    const lifecycleHost = makeLifecycleHost(session)
    recordSessionContextWatermark(session.sessionKey, {
      engine: 'antigravity',
      usedTokens: 165_000,
      windowTokens: 200_000,
    })

    let releaseLoad!: () => void
    let keepLoopAlive: ReturnType<typeof setTimeout> | undefined
    const loadGate = new Promise<void>((resolve) => {
      keepLoopAlive = setTimeout(resolve, 5_000)
      releaseLoad = () => {
        if (keepLoopAlive !== undefined) clearTimeout(keepLoopAlive)
        resolve()
      }
    })
    const history = [
      { role: 'user', text: 'Investigate auto-compact race condition' },
      { role: 'tool', toolName: 'Bash', output: 'RAW_LOG_'.repeat(1_500) },
      { role: 'assistant', text: 'Root cause isolated to submit() rejecting auto compact.' },
    ]

    const autoCompactPromise = maybeAutoCompactAfterTurn(lifecycleHost, session, {
      loadHistoryMessages: async () => {
        await loadGate
        return history
      },
    })
    assert.equal(isSessionCompacting(session.sessionKey), true)

    let runnerEntered = false
    let observedPayload = ''
    const submitHost = makeSubmitHost(session, async (s, payload) => {
      runnerEntered = true
      observedPayload = String(payload)
      markCheckpointTurnOutcome(s, 'completed')
    })

    const submitPromise = submit.call(submitHost, session, 'follow-up user turn', () => {})
    // Yield microtasks: submit must wait for auto-compaction rather than racing into the runner
    await Promise.resolve()
    await Promise.resolve()
    assert.equal(runnerEntered, false, 'submit() must wait while auto-compaction is in progress')

    releaseLoad()
    const [compactOutcome] = await Promise.all([autoCompactPromise, submitPromise])

    assert.equal(compactOutcome.compacted, true)
    assert.equal(compactOutcome.strategy, 'checkpoint_reset')
    assert.equal(runnerEntered, true)
    assert.match(observedPayload, /<openclaude_rolling_checkpoint>/)
    assert.match(observedPayload, /follow-up user turn/)
    assert.equal(
      peekPendingCheckpoint(session.sessionKey),
      null,
      'newly created rolling checkpoint must be consumed and acked after turn succeeds',
    )
    assert.equal(isSessionCompacting(session.sessionKey), false)
  })

  it('(b) submit() still throws SESSION_COMPACT_IN_PROGRESS when mode: auto compaction exceeds wait timeout', async () => {
    const session = makeFakeSession()
    const lifecycleHost = makeLifecycleHost(session)

    let releaseLoad!: () => void
    let keepLoopAlive: ReturnType<typeof setTimeout> | undefined
    const loadGate = new Promise<void>((resolve) => {
      keepLoopAlive = setTimeout(resolve, 5_000)
      releaseLoad = () => {
        if (keepLoopAlive !== undefined) clearTimeout(keepLoopAlive)
        resolve()
      }
    })

    const compactPromise = compactSession.call(lifecycleHost, session, {
      mode: 'auto',
      loadHistoryMessages: async () => {
        await loadGate
        return [
          { role: 'user', text: 'Long running compaction' },
          { role: 'assistant', text: 'Still compacting' },
        ]
      },
    })
    assert.equal(isSessionCompacting(session.sessionKey), true)

    let runnerEntered = false
    const submitHost = makeSubmitHost(session, async () => {
      runnerEntered = true
    })

    await assert.rejects(
      () =>
        submit.call(
          submitHost,
          session,
          'timed out waiting for auto compact',
          () => {},
          undefined,
          undefined,
          undefined,
          undefined,
          { _autoCompactWaitTimeoutMs: 25 },
        ),
      /SESSION_COMPACT_IN_PROGRESS/,
    )
    assert.equal(runnerEntered, false)

    releaseLoad()
    const outcome = await compactPromise
    assert.equal(outcome.ok, true)
    assert.equal(isSessionCompacting(session.sessionKey), false)
  })

  it('(c) manual compactSession remains fail-fast and rejects concurrent submit() with SESSION_COMPACT_IN_PROGRESS', async () => {
    const session = makeFakeSession()
    const lifecycleHost = makeLifecycleHost(session)

    let releaseLoad!: () => void
    let keepLoopAlive: ReturnType<typeof setTimeout> | undefined
    const loadGate = new Promise<void>((resolve) => {
      keepLoopAlive = setTimeout(resolve, 5_000)
      releaseLoad = () => {
        if (keepLoopAlive !== undefined) clearTimeout(keepLoopAlive)
        resolve()
      }
    })

    const compactPromise = compactSession.call(lifecycleHost, session, {
      loadHistoryMessages: async () => {
        await loadGate
        return [
          { role: 'user', text: 'Manual compact turn' },
          { role: 'assistant', text: 'Manual compact reply' },
        ]
      },
    })
    assert.equal(isSessionCompacting(session.sessionKey), true)

    let runnerEntered = false
    const submitHost = makeSubmitHost(session, async () => {
      runnerEntered = true
    })

    await assert.rejects(
      () => submit.call(submitHost, session, 'during manual compact', () => {}),
      /SESSION_COMPACT_IN_PROGRESS/,
    )
    assert.equal(runnerEntered, false)

    releaseLoad()
    await compactPromise
    assert.equal(isSessionCompacting(session.sessionKey), false)
  })

  it('(d) wsConnection emits structured outbound.error with peer + clientMessageId on unhandled inbound.message throw, and preserves legacy error frame otherwise', async () => {
    const fenced = new Set<string>()
    const host = {
      _shuttingDown: false,
      _bridgeConnections: new WeakSet<WebSocket>(),
      _pendingRepoBinds: new Map(),
      _recentHelloPeers: new WeakMap(),
      _promptQueueLifecycleByFrame: new WeakMap(),
      _promptQueueExecutionFenceByFrame: new WeakMap(),
      _outboundRing: {
        isTurnFenced: (sk: string, cmid: string) => fenced.has(`${sk}::${cmid}`),
      },
      wsClients: new Set<WebSocket>(),
      clientsByPeer: new Map<string, Set<WebSocket>>(),
      checkHttpAuth: () => true,
      getUserId: () => 'u-test',
      getWsUserId: () => 'u-test',
      _consumeFrameAuthority: () => true,
      _consumeDispatchAuthority: () => true,
      _dispatchAdmittedClientTurn: async () => {
        throw Object.assign(new Error('SESSION_COMPACT_IN_PROGRESS'), {
          code: 'SESSION_COMPACT_IN_PROGRESS',
        })
      },
      log: {
        info: () => {},
        debug: () => {},
        warn: () => {},
        error: () => {},
      },
    } as unknown as WsConnectionHost

    const server = createServer()
    const wss = new WebSocketServer({ noServer: true })
    server.on('upgrade', (req, socket, head) => {
      wss.handleUpgrade(req, socket, head, (ws) => {
        handleWsConnection.call(host, ws, req)
      })
    })
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()))
    const addr = server.address() as { port: number }
    const client = new WebSocket(`ws://127.0.0.1:${addr.port}/ws`)

    const nextFrame = () =>
      new Promise<Record<string, unknown>>((resolve, reject) => {
        client.once('message', (data) => {
          try {
            resolve(JSON.parse(data.toString()))
          } catch (err) {
            reject(err)
          }
        })
      })

    try {
      await new Promise<void>((resolve, reject) => {
        client.once('open', () => resolve())
        client.once('error', reject)
      })

      // 1. inbound.message with peer + clientMessageId -> structured outbound.error
      const errFramePromise = nextFrame()
      client.send(
        JSON.stringify({
          type: 'inbound.message',
          channel: 'webchat',
          peer: { id: 'peer-codex-1', kind: 'dm' },
          clientMessageId: 'cmid-1536-a',
          content: { text: 'hello' },
        }),
      )
      const errFrame = await errFramePromise
      assert.equal(errFrame.type, 'outbound.error')
      assert.equal(errFrame.channel, 'webchat')
      assert.deepEqual(errFrame.peer, { id: 'peer-codex-1', kind: 'dm' })
      assert.equal(errFrame.clientMessageId, 'cmid-1536-a')
      assert.equal(errFrame.sessionKey, 'agent:main:webchat:dm:peer-codex-1')
      assert.equal(errFrame.code, 'internal_error')
      assert.equal(errFrame.recoveryDisposition, 'terminal')
      assert.equal(errFrame.isFinal, false)
      assert.equal(typeof errFrame.message, 'string')
      assert.equal(
        Value.Check(OutboundError, errFrame),
        true,
        'outbound.error emitted by wsConnection catch must satisfy protocol OutboundError schema',
      )

      // 2. inbound.message without clientMessageId -> preserves legacy { type: 'error' }
      const legacyFramePromise = nextFrame()
      client.send(
        JSON.stringify({
          type: 'inbound.message',
          channel: 'webchat',
          peer: { id: 'peer-codex-1', kind: 'dm' },
          content: { text: 'hello without cmid' },
        }),
      )
      const legacyFrame = await legacyFramePromise
      assert.equal(legacyFrame.type, 'error')
      assert.equal(legacyFrame.error, '服务内部错误，请稍后重试')

      // 3. inbound.message whose turn was already fenced (terminal emitted) -> no duplicate outbound.error
      fenced.add('agent:main:webchat:dm:peer-codex-1::cmid-1536-fenced')
      let unexpectedFrame: Record<string, unknown> | null = null
      const onUnexpected = (data: WebSocket.RawData) => {
        const parsed = JSON.parse(data.toString()) as Record<string, unknown>
        if (parsed.type !== 'pong') unexpectedFrame = parsed
      }
      client.on('message', onUnexpected)
      client.send(
        JSON.stringify({
          type: 'inbound.message',
          channel: 'webchat',
          peer: { id: 'peer-codex-1', kind: 'dm' },
          clientMessageId: 'cmid-1536-fenced',
          content: { text: 'already terminalized' },
        }),
      )
      const pongPromise = new Promise<Record<string, unknown>>((resolve) => {
        const onPong = (data: WebSocket.RawData) => {
          const parsed = JSON.parse(data.toString()) as Record<string, unknown>
          if (parsed.type === 'pong') {
            client.off('message', onPong)
            resolve(parsed)
          }
        }
        client.on('message', onPong)
      })
      client.send(JSON.stringify({ type: 'ping', id: 'fence-check' }))
      await pongPromise
      client.off('message', onUnexpected)
      assert.equal(
        unexpectedFrame,
        null,
        'must not emit duplicate outbound.error when turn is already fenced',
      )
    } finally {
      try {
        client.terminate()
      } catch {}
      wss.close()
      await new Promise<void>((resolve) => server.close(() => resolve()))
    }
  })
})
