import './fixtures/isolatedGatewayHome.js'
import * as assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import { createServer } from 'node:http'
import { afterEach, describe, it } from 'node:test'
import { AUTHORITY_ENGINE_KINDS, OutboundError } from '@openclaude/protocol'
import { Value } from '@sinclair/typebox/value'
import { WebSocket, WebSocketServer } from 'ws'
import { getEngineCapabilities } from '../engine/engineAdapter.js'
import {
  clearSessionAutoCompactState,
  maybeAutoCompactAfterTurn,
  recordSessionContextWatermark,
} from '../sessionAutoCompact.js'
import {
  AUTO_COMPACT_WAIT_TIMEOUT_MS,
  clearPendingCheckpoint,
  isSessionCompacting,
  markCheckpointTurnOutcome,
  markSessionCompacting,
  unmarkSessionCompacting,
  peekPendingCheckpoint,
  waitForAutoCompaction,
} from '../sessionCheckpointStore.js'
import { type SessionLifecycleHost, compactSession } from '../sessionLifecycle.js'
import { residentTurnServices } from '../residentTurnServices.js'
import { type SessionSubmitHost, submit } from '../sessionSubmit.js'
import type { AgentSession } from '../sessionTypes.js'
import { type WsConnectionHost, handleWsConnection } from '../wsConnection.js'

const cleanupKeys: string[] = []

afterEach(() => {
  while (cleanupKeys.length > 0) {
    const key = cleanupKeys.pop()!
    unmarkSessionCompacting(key)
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
    _turnServices: residentTurnServices,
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

  for (const engine of AUTHORITY_ENGINE_KINDS) {
    it(`OCV5-1623 ${engine}: an approval arriving during a 25s auto-compact runs once, after handoff`, async (t) => {
      const session = makeFakeSession({ providerTag: engine })
      const inputs: string[] = []
      const statuses: unknown[] = []
      const host = makeSubmitHost(session, async (_s, input) => { inputs.push(String(input)) })
      const message = '已批准开工 OCV5-1621'
      let release!: () => void
      const summary = new Promise<void>((resolve) => { release = resolve })
      const lifecycle = makeLifecycleHost(session)
      const capabilities = getEngineCapabilities(engine) ?? session.runner.capabilities
      const route: string[] = []
      Object.assign(session.runner, {
        capabilities,
        compactForHandoff: async () => {
          route.push('rpc')
          await summary
          return { summaryText: 'RPC handoff summary' }
        },
      })
      lifecycle.submit = async (owner, prompt) => {
        assert.match(String(prompt), /^\/compact/)
        route.push('slash')
        await summary
        owner._lastNativeCompactionSummary = 'Native slash summary'
      }
      const compact = compactSession.call(lifecycle, session, {
        mode: 'auto',
        loadHistoryMessages: async () => {
          route.push('checkpoint')
          await summary
          return [{ role: 'user', text: 'Inspect rollback' }, { role: 'assistant', text: 'Approval required' }]
        },
      })
      await new Promise<void>((resolve) => setImmediate(resolve))
      const expected = engine === 'ccb' || engine === 'grok' ? 'slash'
        : engine === 'codex' || engine === 'pi' ? 'rpc' : 'checkpoint'
      assert.deepEqual(route, [expected])
      assert.equal(isSessionCompacting(session.sessionKey), true)
      t.mock.timers.enable({ apis: ['setTimeout'] })
      const result = submit.call(host, session, message, (event) => {
        if (event.kind === 'turn_status') statuses.push(event.status)
      }).then(() => 'done', (err: unknown) => String(err))
      t.mock.timers.tick(25_000)
      await new Promise<void>((resolve) => setImmediate(resolve))
      assert.deepEqual(inputs, [])
      assert.equal(session._activeTurnCount, 0)
      t.mock.timers.reset()
      release()
      const outcome = await compact
      assert.equal(outcome.ok, true)
      assert.equal(outcome.strategy, expected === 'checkpoint' ? 'checkpoint_reset' : 'native_summary')
      assert.equal(await result, 'done')
      assert.deepEqual(statuses, ['compacting', null])
      assert.equal(inputs.length, 1)
      assert.match(inputs[0]!, /已批准开工 OCV5-1621/)
      assert.equal(session._idleWaiters?.size, 0)
    })
  }

  it('OCV5-1659: waitForAutoCompaction defaults to 30s (not 5 min) and honors explicit _autoCompactWaitTimeoutMs override', async (t) => {
    assert.equal(AUTO_COMPACT_WAIT_TIMEOUT_MS, 30_000)
    const session = makeFakeSession()
    markSessionCompacting(session.sessionKey, 'auto')
    t.mock.timers.enable({ apis: ['setTimeout'] })
    const defaultWait = waitForAutoCompaction(session.sessionKey)
    let settled: boolean | undefined
    void defaultWait.then((v) => { settled = v })
    t.mock.timers.tick(29_999)
    await new Promise<void>((resolve) => setImmediate(resolve))
    assert.equal(settled, undefined)
    t.mock.timers.tick(1)
    assert.equal(await defaultWait, false)

    // Explicit override > 30s still works (e.g. 57s compact with 60s override).
    const inputs: string[] = []
    const host = makeSubmitHost(session, async (_s, input) => { inputs.push(String(input)) })
    const extendedSubmit = submit.call(
      host, session, 'explicit longer wait', () => {},
      undefined, undefined, undefined, undefined,
      { _autoCompactWaitTimeoutMs: 60_000 },
    )
    t.mock.timers.tick(57_000)
    await new Promise<void>((resolve) => setImmediate(resolve))
    assert.deepEqual(inputs, [])
    t.mock.timers.reset()
    unmarkSessionCompacting(session.sessionKey)
    await extendedSubmit
    assert.deepEqual(inputs, ['explicit longer wait'])
  })

  it('OCV5-1659: submit() gracefully cancels timed-out internal auto-compact and admits follow-up without SESSION_COMPACT_IN_PROGRESS', async () => {
    const session = makeFakeSession()
    const abort = new AbortController()
    let interruptReason: string | undefined
    session._turnInternalCompact = true
    session._externalTurnAbort = abort
    Object.assign(session.runner, {
      interrupt: (reason?: string) => {
        interruptReason = reason
        session._turnInternalCompact = false
        session._externalTurnAbort = undefined
        unmarkSessionCompacting(session.sessionKey)
        return true
      },
    })
    markSessionCompacting(session.sessionKey, 'auto')

    const inputs: string[] = []
    const host = makeSubmitHost(session, async (_s, input) => { inputs.push(String(input)) })
    const keepLoopAlive = setTimeout(() => {}, 5_000)
    try {
      await submit.call(
        host, session, 'follow-up after auto-compact timeout', () => {},
        undefined, undefined, undefined, undefined,
        { _autoCompactWaitTimeoutMs: 25 },
      )
    } finally {
      clearTimeout(keepLoopAlive)
    }
    assert.equal(abort.signal.aborted, true)
    assert.equal(interruptReason, 'system')
    assert.equal(isSessionCompacting(session.sessionKey), false)
    assert.deepEqual(inputs, ['follow-up after auto-compact timeout'])
  })

  it('OCV5-1659: submit() invokes registered auto-compact cancel hook on timeout and lets follow-up proceed once released', async () => {
    const session = makeFakeSession()
    let cancelCalls = 0
    markSessionCompacting(session.sessionKey, 'auto', () => {
      cancelCalls++
      setTimeout(() => unmarkSessionCompacting(session.sessionKey), 5)
    })
    const inputs: string[] = []
    const host = makeSubmitHost(session, async (_s, input) => { inputs.push(String(input)) })
    const keepLoopAlive = setTimeout(() => {}, 5_000)
    try {
      await submit.call(
        host, session, 'follow-up via cancel hook', () => {},
        undefined, undefined, undefined, undefined,
        { _autoCompactWaitTimeoutMs: 25 },
      )
    } finally {
      clearTimeout(keepLoopAlive)
    }
    assert.equal(cancelCalls, 1)
    assert.equal(isSessionCompacting(session.sessionKey), false)
    assert.deepEqual(inputs, ['follow-up via cancel hook'])
  })

  it('OCV5-1623: lock replacement keeps the same pending submission; another session is independent', async () => {
    const a = makeFakeSession()
    const b = makeFakeSession()
    const order: string[] = []
    const run = async (s: AgentSession) => { order.push(s.sessionKey) }
    markSessionCompacting(a.sessionKey, 'auto')
    const pending = submit.call(makeSubmitHost(a, run), a, 'first', () => {})
    unmarkSessionCompacting(a.sessionKey)
    markSessionCompacting(a.sessionKey, 'auto')
    await submit.call(makeSubmitHost(b, run), b, 'other', () => {})
    assert.deepEqual(order, [b.sessionKey])
    unmarkSessionCompacting(a.sessionKey)
    await pending
    assert.deepEqual(order, [b.sessionKey, a.sessionKey])
  })

  it('OCV5-1623: stale session cannot run after the compactor releases it', async () => {
    const session = makeFakeSession()
    let starts = 0
    const host = makeSubmitHost(session, async () => { starts++ })
    markSessionCompacting(session.sessionKey, 'auto')
    const pending = submit.call(host, session, 'stale', () => {})
    host.sessions.delete(session.sessionKey)
    unmarkSessionCompacting(session.sessionKey)
    await assert.rejects(pending, { code: 'SYSTEM_INTERRUPT' })
    assert.equal(starts, 0)
    assert.equal(session._idleWaiters?.size, 0)
  })

  it('OCV5-1623: losing the queue lease releases the waiter, never the owner or a late engine turn', async () => {
    const session = makeFakeSession()
    const lease = new AbortController()
    let starts = 0
    const host = makeSubmitHost(session, async () => { starts++ })
    markSessionCompacting(session.sessionKey, 'auto')
    const pending = submit.call(host, session, 'queued', () => {}, undefined, undefined, undefined, undefined, {
      queueLifecycle: { queueTurn: true, signal: lease.signal, onTurnReserved: async () => assert.fail() },
    })
    lease.abort()
    await assert.rejects(pending, { code: 'DURABLE_DISPATCH_UNAVAILABLE' })
    assert.equal(isSessionCompacting(session.sessionKey), true)
    assert.equal(session._idleWaiters?.size, 0)
    unmarkSessionCompacting(session.sessionKey)
    await new Promise<void>((resolve) => setImmediate(resolve))
    assert.equal(starts, 0)
  })

  for (const lost of ['lease', 'session'] as const) {
    it(`rechecks the ${lost} after the timeout's cancellation drain before taking the submit lock`, async () => {
      const session = makeFakeSession()
      const lease = new AbortController()
      const originalLock = session.lock
      let starts = 0
      let cancellations = 0
      const host = makeSubmitHost(session, async () => { starts++ })
      markSessionCompacting(session.sessionKey, 'auto', () => {
        cancellations++
        // The first wait is over. Invalidate ownership during the drain,
        // then release the native mutex so readiness alone would pass.
        queueMicrotask(() => {
          if (lost === 'lease') lease.abort()
          else host.sessions.delete(session.sessionKey)
          unmarkSessionCompacting(session.sessionKey)
        })
      })
      await assert.rejects(submit.call(host, session, 'queued', () => {}, undefined, undefined, undefined, undefined, {
        _autoCompactWaitTimeoutMs: 0,
        queueLifecycle: { queueTurn: true, signal: lease.signal, onTurnReserved: async () => assert.fail() },
      }), { code: lost === 'lease' ? 'DURABLE_DISPATCH_UNAVAILABLE' : 'SYSTEM_INTERRUPT' })
      assert.equal(cancellations, 1)
      assert.equal(starts, 0)
      assert.equal(session.lock, originalLock)
      assert.equal(session._idleWaiters?.size, 0)
      assert.equal(host._promptQueueExecutionKeys.has(session.sessionKey), false)
    })
  }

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
    let rejection: Error = Object.assign(new Error(), { code: 'SESSION_COMPACT_IN_PROGRESS' })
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
        throw rejection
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
      assert.equal(errFrame.code, 'session_compact_in_progress')
      assert.match(String(errFrame.message), /正在整理长对话/)
      assert.equal((errFrame.userError as { retryable: boolean }).retryable, true)
      assert.equal(errFrame.recoveryDisposition, 'retryable')
      assert.equal(errFrame.isFinal, false)
      assert.equal(typeof errFrame.message, 'string')
      assert.equal(
        Value.Check(OutboundError, errFrame),
        true,
        'outbound.error emitted by wsConnection catch must satisfy protocol OutboundError schema',
      )

      for (const [reason, code, disposition] of [
        ['SYSTEM_INTERRUPT', 'system_interrupt', 'terminal'],
        ['DURABLE_DISPATCH_UNAVAILABLE', 'durable_dispatch_unavailable', 'retryable'],
        ['RUNTIME_RECYCLE_DRAINING', 'admission_restart_unexecuted', 'retryable'],
        ['MODEL_SWITCH_IN_PROGRESS', 'model_config_changed_retry_turn', 'retryable'],
        ['MODEL_SWITCH_EXPIRED', 'model_not_available', 'terminal'],
        ['COMPAT_CONFIG_CONFLICT', 'model_config_changed_retry_turn', 'terminal'],
        ['CODEX_PERSISTENT_UNAVAILABLE', 'model_not_available', 'terminal'],
        ['CC5_BACKEND_SCOPE_CHANGED', 'new_session_required', 'terminal'],
      ] as const) {
        rejection = reason === 'RUNTIME_RECYCLE_DRAINING'
          ? Object.assign(new Error('PRIVATE'), { code: reason })
          : new Error(`${reason}: PRIVATE`)
        const response = nextFrame()
        client.send(JSON.stringify({
          type: 'inbound.message', channel: 'webchat', peer: { id: 'peer-codex-1', kind: 'dm' },
          clientMessageId: `msg-${reason}`, content: { text: 'hello' },
        }))
        const frame = await response
        assert.equal(Value.Check(OutboundError, frame), true)
        assert.equal(frame.code, code)
        assert.equal(frame.admissionCode, reason)
        assert.equal(frame.recoveryDisposition, disposition)
        assert.equal((frame.userError as { retryable: boolean }).retryable, disposition === 'retryable')
        assert.doesNotMatch(JSON.stringify(frame), /PRIVATE/)
      }
      for (const minutes of [7, 16]) {
        rejection = Object.assign(new Error(`IDLE_RECOVERY_PENDING:${minutes}`), { code: 'IDLE_RECOVERY_PENDING' })
        const response = nextFrame()
        client.send(JSON.stringify({
          type: 'inbound.message', channel: 'webchat', peer: { id: 'peer-codex-1', kind: 'dm' },
          clientMessageId: 'cmid-idle-wait', content: { text: 'idle wait' },
        }))
        const idleFrame = await response
        assert.equal(Value.Check(OutboundError, idleFrame), true)
        if (minutes === 7) {
          assert.equal(idleFrame.code, 'session_compact_in_progress')
          assert.equal(idleFrame.admissionCode, 'IDLE_RECOVERY_PENDING')
          assert.equal(idleFrame.idleRecoveryMinutes, minutes)
          assert.equal(idleFrame.recoveryDisposition, 'terminal')
          assert.match(String(idleFrame.message), /约 7 分钟后可继续/)
          assert.deepEqual((idleFrame.userError as { actions: string[] }).actions, ['wait'])
        } else {
          assert.equal(idleFrame.code, 'internal_error')
          assert.equal(idleFrame.idleRecoveryMinutes, undefined)
        }
      }
      rejection = new Error('unexpected fault')
      const unexpected = nextFrame()
      client.send(JSON.stringify({
        type: 'inbound.message', channel: 'webchat', peer: { id: 'peer-codex-1', kind: 'dm' },
        clientMessageId: 'cmid-1623-unknown', content: { text: 'actual error' },
      }))
      assert.equal((await unexpected).code, 'internal_error')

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
