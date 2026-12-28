import './fixtures/isolatedGatewayHome.js'
import * as assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, it } from 'node:test'
import {
  computeSchemaFilteredArgsSha256,
  computeToolIdempotencyKey,
  type ExecutionPolicyEnvelope,
} from '@openclaude/protocol'
import {
  clearPendingCheckpoint,
  isSessionAutoCompacting,
  isSessionCompacting,
  markSessionCompacting,
  unmarkSessionCompacting,
} from '../sessionCheckpointStore.js'
import {
  clearSessionAutoCompactState,
  maybeAutoCompactAfterTurn,
  recordSessionContextWatermark,
} from '../sessionAutoCompact.js'
import type { SessionLifecycleHost } from '../sessionLifecycle.js'
import { residentTurnServices } from '../residentTurnServices.js'
import { submit, type SessionSubmitHost } from '../sessionSubmit.js'
import { _runOneTurn, type TurnRunnerHost } from '../sessionTurnRunner.js'
import { createTurnAttemptState, type TurnAttemptParams, type TurnRunnerDeps } from '../session/turnState.js'
import { persistCompletedTurnResult } from '../session/turnCompletedPersist.js'
import { handleTurnIdleTimeoutError, TurnIdleTimeoutError } from '../session/submitLifecycle.js'
import type { AgentSession } from '../sessionTypes.js'
import type { SessionStreamEvent, TurnSummary } from '../engine/engineEvents.js'
import {
  setV3MasterSinkSingleton,
  type V3MasterSink,
  type V3MasterSinkPayload,
} from '../v3MasterSink.js'
import { ExecEnvLeaseManager } from '../execEnv/execEnvLease.js'
import { ToolBrokerServer } from '../execEnv/toolBroker.js'
import {
  consumeCodexStdoutChunk,
  shutdown as codexShutdown,
  type CodexRpcTransportHost,
} from '../engine/codexRpcTransport.js'

const tempDirs: string[] = []
const activeSessionKeys: string[] = []

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  tempDirs.push(dir)
  return dir
}

beforeEach(() => {
  setV3MasterSinkSingleton({
    persistOrQueue: async () => ({ ok: true }),
    attemptOnce: async () => ({ ok: true }),
  } as unknown as V3MasterSink)
})

afterEach(() => {
  setV3MasterSinkSingleton(null)
  while (activeSessionKeys.length > 0) {
    const key = activeSessionKeys.pop()!
    unmarkSessionCompacting(key)
    clearSessionAutoCompactState(key)
  }
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop()!, { recursive: true, force: true })
  }
})

function makeFakeSession(overrides?: Partial<AgentSession>): AgentSession {
  const sessionKey = overrides?.sessionKey ?? `agent:main:webchat:dm:p0-${Math.random().toString(36).slice(2, 10)}`
  activeSessionKeys.push(sessionKey)
  const runner = Object.assign(new EventEmitter(), {
    engineId: 'antigravity',
    isRunning: true,
    hasWarmProcess: true,
    pendingToolCalls: 0,
    lastActivityAt: Date.now(),
    model: 'antigravity-gemini-4-neon',
    capabilities: {
      billingMode: 'external' as const,
      supportsEffort: true,
      resumeKind: 'antigravity-session' as const,
      needsServerRequestId: false,
      historyMode: 'native-resume' as const,
      permissionModel: 'forced-unattended' as const,
      emitsCallUsage: false,
      emitsToolInputDeltas: false,
      supportsNativeCompact: false,
      multimodalInput: 'text-only' as const,
    },
    setTraceId: () => {},
    setEffortLevel: () => {},
    setModel: () => {},
    setGoalState: async () => {},
    interrupt: () => {},
    shutdown: async () => {},
    clearSessionId: () => {},
  })
  return {
    sessionKey,
    agentId: 'main',
    channel: 'webchat',
    peerId: sessionKey.split(':').pop() ?? 'peer-1',
    userId: 'u-p0',
    providerTag: 'antigravity',
    model: 'antigravity-gemini-4-neon',
    workspaceCwd: '/tmp',
    runner: runner as unknown as AgentSession['runner'],
    ccbSessionId: 'native-p0',
    totalCostUSD: 0,
    totalInputTokens: 0,
    totalOutputTokens: 0,
    totalCacheReadTokens: 0,
    totalCacheCreationTokens: 0,
    turns: 0,
    lock: Promise.resolve(),
    toolUseIdToName: new Map(),
    _activeTurnCount: 0,
    _activeClientTurnCount: 0,
    _idleInternalTurns: 0,
    ...overrides,
  } as unknown as AgentSession
}

function makeSubmitHost(
  session: AgentSession,
  runOneTurnImpl: (s: AgentSession, payload: unknown) => Promise<void>,
): SessionSubmitHost {
  return {
    _turnServices: residentTurnServices,
    sessions: new Map([[session.sessionKey, session]]),
    _sessionIdToKey: new Map([[session.peerId, session.sessionKey]]),
    _resumeMap: new Map(),
    _resumeMapTimestamps: new Map(),
    _resumeMapProvider: new Map(),
    _resumeMapLastCost: new Map(),
    _resumeMapCostImprecise: new Map(),
    _resumeMapHistory: new Map(),
    _resumeHeadPromotedFromHistory: new Map(),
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
    _forgetResumeEntry: () => {},
    _trackPersistence: () => {},
    scheduleIdleDrain: () => {},
    config: { defaults: { model: 'antigravity-gemini-4-neon' } },
    runOneTurnWithRetry: async (s: AgentSession, payload: unknown) => {
      await runOneTurnImpl(s, payload)
    },
    getOrCreate: async () => session,
  } as unknown as SessionSubmitHost
}

describe('P0-1: sessionSubmit lock deadlock immunity and credit budget isolation', () => {
  it('applies _turnCreditBudgetFen only after acquiring session.lock so queued turns cannot overwrite active turn budget', async () => {
    const session = makeFakeSession()
    let resolveTurn1Entered!: () => void
    const turn1Entered = new Promise<void>((r) => {
      resolveTurn1Entered = r
    })
    let releaseTurn1!: () => void
    const turn1Gate = new Promise<void>((r) => {
      releaseTurn1 = r
    })
    let callIdx = 0
    const observedBudgets: Array<bigint | undefined> = []
    const host = makeSubmitHost(session, async (s) => {
      callIdx += 1
      if (callIdx === 1) {
        observedBudgets.push(s._turnCreditBudgetFen)
        resolveTurn1Entered()
        await turn1Gate
        // Must still observe Turn 1's budget even while Turn 2 is queued
        observedBudgets.push(s._turnCreditBudgetFen)
      } else {
        observedBudgets.push(s._turnCreditBudgetFen)
      }
    })

    const p1 = submit.call(host, session, 'turn 1', () => {}, undefined, undefined, undefined, undefined, {
      creditBudgetFen: 100n,
    })
    await turn1Entered

    const p2 = submit.call(host, session, 'turn 2', () => {}, undefined, undefined, undefined, undefined, {
      creditBudgetFen: 250n,
    })
    await new Promise((r) => setTimeout(r, 15))
    assert.equal(session._turnCreditBudgetFen, 100n, 'queued turn 2 must not overwrite active turn 1 budget')

    // A failing pre-lock turn must also leave active budget untouched
    const badHost = {
      ...host,
      _ownsPromptQueueExecutionFence: () => false,
    } as unknown as SessionSubmitHost
    await assert.rejects(
      () =>
        submit.call(badHost, session, 'turn bad', () => {}, undefined, undefined, undefined, undefined, {
          creditBudgetFen: 999n,
          queueExecutionFence: { sessionKey: session.sessionKey, ownerId: 'stale' } as never,
        }),
      /PROMPT_QUEUE_EXECUTION_INVARIANT/,
    )
    assert.equal(session._turnCreditBudgetFen, 100n)

    releaseTurn1()
    await Promise.all([p1, p2])
    assert.deepEqual(observedBudgets, [100n, 100n, 250n])
    assert.equal(session._turnCreditBudgetFen, undefined)
    assert.equal(session._activeTurnCount, 0)
  })

  it('a child cannot widen a parent denial or override its own explicit opt-out', async () => {
    const { writeMemoryTurnPolicy, readMemoryTurnPolicy, clearMemoryTurnPolicy } = await import('@openclaude/storage')
    const { memoryPromptMode } = await import('../engine/memoryPromptPolicy.js')
    const parentSessionKey = 'agent:main:webchat:dm:parent-memory'
    const session = makeFakeSession({ parentSessionKey })
    Object.assign(session.runner, { isRunning: false, hasWarmProcess: false })
    const seen: string[] = []
    const host = makeSubmitHost(session, async current => {
      const policy = await readMemoryTurnPolicy(current.sessionKey)
      assert.equal(policy.allowed, false)
      assert.equal(memoryPromptMode(current.agentId, current.sessionKey), 'none')
      seen.push(policy.reason)
    })
    try {
      await writeMemoryTurnPolicy(parentSessionKey, { allowed: true, reason: 'on_demand_session' })
      await submit.call(host, session, '别用之前的偏好', () => {})
      await writeMemoryTurnPolicy(parentSessionKey, { allowed: false, reason: 'explicit_ignore' })
      await submit.call(host, session, '继续上次的任务', () => {})
      assert.deepEqual(seen, ['explicit_ignore', 'inherited_parent_deny'])
      assert.equal(memoryPromptMode(session.agentId, session.sessionKey), 'full')
    } finally { await clearMemoryTurnPolicy(parentSessionKey) }
  })

  it('always releases session.lock even when turnRecall rejects during finally cleanup', async () => {
    const session = makeFakeSession()
    let recallCalls = 0
    ;(session.runner as unknown as { bindTurnRecall: () => Promise<() => void> }).bindTurnRecall = () => {
      recallCalls += 1
      if (recallCalls === 1) {
        return Promise.reject(new Error('recall store exploded'))
      }
      return Promise.resolve(() => {})
    }

    let turn2Ran = false
    const host = makeSubmitHost(session, async () => {
      turn2Ran = true
    })

    await assert.rejects(
      () => submit.call(host, session, 'turn 1 triggers recall failure', () => {}),
      /recall store exploded/,
    )
    assert.equal(session._activeTurnCount, 0)

    // Session lock must NOT be deadlocked — Turn 2 must acquire lock and complete
    await submit.call(host, session, 'turn 2 succeeds', () => {})
    assert.equal(turn2Ran, true)
    assert.equal(session._activeTurnCount, 0)
  })
})

describe('P0-3: background auto-compact must not reject user follow-up turns', () => {
  it('still rejects user submit during manual compaction, but lets user submit queue during auto-compact', async () => {
    const ckptDir = makeTempDir('oc-p0-3-ckpt-')
    const session = makeFakeSession()

    // 1. Manual compaction still fails fast with SESSION_COMPACT_IN_PROGRESS
    assert.equal(markSessionCompacting(session.sessionKey), true)
    assert.equal(isSessionAutoCompacting(session.sessionKey), false)
    const host = makeSubmitHost(session, async () => {})
    await assert.rejects(
      () => submit.call(host, session, 'user message during manual compact', () => {}),
      /SESSION_COMPACT_IN_PROGRESS/,
    )
    unmarkSessionCompacting(session.sessionKey)

    // 2. Background post-turn auto-compact marks mode='auto' and lets user follow-up wait on session.lock
    recordSessionContextWatermark(session.sessionKey, {
      engine: 'antigravity',
      usedTokens: 170_000,
      windowTokens: 200_000,
    })
    let releaseHistoryLoad!: () => void
    const historyGate = new Promise<void>((r) => {
      releaseHistoryLoad = r
    })
    const eventsOrder: string[] = []
    const lifecycleHost = {
      sessions: new Map([[session.sessionKey, session]]),
      _resumeMap: new Map(),
      _resumeMapTimestamps: new Map(),
      _resumeMapProvider: new Map(),
      _resumeMapLastCost: new Map(),
      _resumeMapCostImprecise: new Map(),
      _resumeMapHistory: new Map(),
      _saveResumeMap: () => {},
      submit: async () => {},
    } as unknown as SessionLifecycleHost

    const autoCompactPromise = maybeAutoCompactAfterTurn(lifecycleHost, session, {
      checkpointDir: ckptDir,
      loadHistoryMessages: async () => {
        eventsOrder.push('auto_compact_started')
        await historyGate
        eventsOrder.push('auto_compact_loaded')
        return [
          { role: 'user', text: 'First turn' },
          { role: 'tool', toolName: 'Bash', output: 'X'.repeat(12_000) },
          { role: 'assistant', text: 'Done' },
        ]
      },
    })

    // Wait a tick for auto-compact to acquire lock and pause inside loadHistoryMessages
    await new Promise((r) => setTimeout(r, 10))
    assert.equal(isSessionCompacting(session.sessionKey), true)
    assert.equal(isSessionAutoCompacting(session.sessionKey), true)

    // User follow-up arrives while auto-compact is in progress: MUST NOT reject!
    const followUpHost = makeSubmitHost(session, async () => {
      eventsOrder.push('user_followup_ran')
    })
    const followUpPromise = submit.call(followUpHost, session, 'normal user follow-up', () => {})

    await new Promise((r) => setTimeout(r, 15))
    assert.deepEqual(eventsOrder, ['auto_compact_started'], 'follow-up must wait on session.lock until auto-compact releases it')

    releaseHistoryLoad()
    const [compactOutcome] = await Promise.all([autoCompactPromise, followUpPromise])
    assert.equal(compactOutcome.compacted, true)
    assert.deepEqual(eventsOrder, ['auto_compact_started', 'auto_compact_loaded', 'user_followup_ran'])
    assert.equal(isSessionCompacting(session.sessionKey), false)
    clearPendingCheckpoint(session.sessionKey, ckptDir)
  })
})

describe('P0-4: turn terminal state machine hardening', () => {
  it('persists a crashed terminal snapshot when submittedTurn.summary rejects so durable inbox is never orphaned', async () => {
    const capturedPayloads: V3MasterSinkPayload[] = []
    setV3MasterSinkSingleton({
      persistOrQueue: async (payload: V3MasterSinkPayload) => {
        capturedPayloads.push(payload)
        return { ok: true }
      },
      attemptOnce: async () => ({ ok: true }),
    } as unknown as V3MasterSink)

    const session = makeFakeSession()
    ;(session.runner as unknown as { submitTurn: () => unknown }).submitTurn = () => ({
      submitted: Promise.resolve(),
      summary: Promise.reject(new Error('rpc stream broken')),
      finalized: false,
      end: () => {},
      getPhantomSignals: () => ({ apiState: 'unknown' as const, skipReason: null }),
      getPartialSnapshot: () => ({
        assistantText: '',
        thinkingText: '',
        assistantSegments: [],
        thinkingSegments: [],
        completedTools: [],
        runtimeEvents: [],
      }),
    })

    const host: TurnRunnerHost = {
      _turnServices: residentTurnServices,
      getByKey: (k) => (k === session.sessionKey ? session : undefined),
      _awaitBoundedOutputDrain: async () => {},
      _dispatchPostTerminalRuntimeEvent: () => {},
      _forgetResumeEntry: () => {},
      _markResumeRejectedFromError: () => [],
      _resumeMap: new Map(),
      _resumeMapCostImprecise: new Map(),
      _resumeMapHistory: new Map(),
      _resumeMapLastCost: new Map(),
      _resumeMapProvider: new Map(),
      _resumeMapTimestamps: new Map(),
      _runOneTurn: async () => {},
      _saveResumeMap: () => {},
      _settleDrainedOwnerGroups: () => {},
      _takePreStartStop: () => false,
      _terminalRequestGraceMs: 25,
      _trackPersistence: () => {},
      _transientRetryDelayMs: () => 10,
      drainPendingAgentGroups: () => [],
      interrupt: () => false,
      shouldClassifyExitAsServiceRestart: () => false,
    }

    const events: SessionStreamEvent[] = []
    await _runOneTurn.call(
      host,
      session,
      'hello',
      (e) => events.push(e),
      'req-p04a',
      'trace-p04a',
      undefined,
      undefined,
      undefined,
      undefined,
      'tk-p04a',
      'cmsg-p04a',
    )

    assert.equal(capturedPayloads.length, 1, 'summary rejection must persist crashed terminal snapshot to master sink')
    assert.equal(capturedPayloads[0].status, 'crashed')
    assert.equal(capturedPayloads[0].errorCode, 'TURN_FINALIZE_ERROR')
    assert.match(String(capturedPayloads[0].errorDetail), /rpc stream broken/)
    assert.equal(session._recentTerminalRing?.[0]?.clientMessageId, 'cmsg-p04a')
    assert.equal(session._recentTerminalRing?.[0]?.errorCode, 'TURN_FINALIZE_ERROR')
    assert.equal(events.filter((e) => e.kind === 'error').length, 1, 'must emit exactly one terminal error event')
  })

  it('guards persistCompletedTurnResult with synchronous terminalPersistenceClaim CAS against concurrent partial claim', async () => {
    const session = makeFakeSession({ turns: 2 })
    const state = createTurnAttemptState(() => {}, () => {})
    state.terminalPersistenceClaim = 'partial'

    let sinkCalls = 0
    const deps = {
      persistServerAuthoredTurnOutcome: async () => {
        sinkCalls += 1
        return 'acked' as const
      },
      applyPlatformCostIfMissing: async () => null,
      recordTurnContextWatermarkForAutoCompact: () => {},
      saveResumeMap: () => {},
      trackPersistence: () => {},
      settleDrainedOwnerGroups: () => {},
      recordTurnUsage: () => {},
      mapTurnTerminalStatus: () => 'completed' as const,
      normalizeAssistantOutputUiFences: (t: string) => t,
      wireTerminalCodeForTape: () => undefined,
      tapeErrorCodeForGenericFailure: () => 'TURN_FAILED',
      drainPendingAgentGroups: () => [],
      enrichContextPressure: (p: unknown) => p,
    } as unknown as TurnRunnerDeps

    const params: TurnAttemptParams = {
      session,
      userTextOrBlocks: 'hello',
      onEvent: () => {},
      retryRuntimeEvents: [],
      retryAssistantSegments: [],
      retryThinkingSegments: [],
      retryTools: [],
      retryStructuredBlocks: [],
      queueTurn: false,
      retryPhantomErrors: false,
      retryTransientErrors: false,
      attemptOrdinal: 0,
      prevCostUSD: 0,
      prevTurns: 2,
      prevLastCcbCost: 0,
      turnStartTime: Date.now(),
    }

    const summary: TurnSummary = {
      usage: { inputTokens: 10, outputTokens: 5, cacheReadTokens: 0, cacheCreationTokens: 0, totalTokens: 15, cost: 0 },
      assistantText: 'late completion',
      thinkingText: '',
      assistantSegments: [],
      thinkingSegments: [],
      tools: [],
      runtimeEvents: [],
      stopReason: 'end_turn',
      numTurns: 1,
      isError: false,
      staleResumeId: false,
      phantomSignals: { apiState: 'unknown', skipReason: null },
    }

    const res = await persistCompletedTurnResult({
      state,
      params,
      deps,
      result: summary,
      terminalOverride: null,
    })

    assert.equal(res.persistenceAcknowledged, false)
    assert.equal(res.persistenceQueuedToOutbox, false)
    assert.equal(state.terminalPersistenceClaim, 'partial')
    assert.equal(session.turns, 2, 'skipped completion must not mutate session.turns')
    assert.equal(sinkCalls, 0, 'skipped completion must not double-write master sink')
  })

  it('marks dirty session _replacing=true and invokes onDetachedStuckSession when watchdog detach grace expires', async () => {
    const session = makeFakeSession()
    const sessions = new Map([[session.sessionKey, session]])
    const sessionIdToKey = new Map([[session.peerId, session.sessionKey]])
    const neverSettlingTurn = new Promise<void>(() => {})
    const logicalTurnAbort = new AbortController()
    const err = new TurnIdleTimeoutError('idle timeout (1800s no output)')
    logicalTurnAbort.abort(err)

    await handleTurnIdleTimeoutError({
      err,
      session,
      traceId: 'trace-watchdog',
      logicalTurnAbort,
      logicalTurnRun: neverSettlingTurn,
      onEvent: () => {},
      trackPersistence: () => {},
      drainGraceMs: 5,
      shutdownGraceMs: 5,
      onDetachedStuckSession: (dirty) => {
        if (sessions.get(dirty.sessionKey) === dirty) sessions.delete(dirty.sessionKey)
        if (sessionIdToKey.get(dirty.peerId) === dirty.sessionKey && !sessions.has(dirty.sessionKey)) {
          sessionIdToKey.delete(dirty.peerId)
        }
      },
    })

    assert.equal(session._replacing, true)
    assert.equal(sessions.has(session.sessionKey), false)
    assert.equal(sessionIdToKey.has(session.peerId), false)
  })
})

describe('P0-2: ToolBrokerServer, ExecEnvLeaseManager, and CodexRpcTransport bounds and timeout reset', () => {
  it('bounds ToolBrokerServer WAL & fallbackSpillStore and cleans up policies on lease close or terminal disconnect', async () => {
    let now = 10_000
    const leaseMgr = new ExecEnvLeaseManager({
      clock: () => now,
      defaultTtlMs: 5_000,
      closedLeaseTtlMs: 1_000,
      maxClosedLeases: 2,
    })
    const broker = new ToolBrokerServer({
      leaseManager: leaseMgr,
      requireFencingToken: true,
      requireCapabilityToken: false,
      allowEphemeralSideEffects: true,
      maxInlinePayloadBytes: 64,
      maxWalEntries: 3,
      maxFallbackSpillBytes: 512,
      clock: () => now,
    })
    broker.registerTool({
      canonicalName: 'read_file',
      readOnly: true,
      idempotent: true,
      handler: async (args) => ({ data: 'Z'.repeat(Number(args.size ?? 10)) }),
    })

    const normalPolicy: ExecutionPolicyEnvelope = {
      schemaVersion: 1,
      mode: 'normal',
      allowedTools: ['read_file'],
      allowNetworkEgress: false,
      allowWorkspaceWrite: false,
      allowSubprocessSpawn: false,
    }
    const lease = leaseMgr.issueLease({
      execEnvId: 'env-p02',
      incarnationId: 'inc-1',
      sessionKey: 'sess:p02',
    })
    broker.setPolicy(lease.leaseId, normalPolicy)
    assert.equal(broker.policyCount, 1)

    for (let i = 0; i < 6; i++) {
      const args = { size: 220, seq: i }
      const argsSha256 = computeSchemaFilteredArgsSha256(args, null)
      const callId = `call-${i}`
      const res = await broker.invoke({
        schemaVersion: 1,
        leaseId: lease.leaseId,
        fencingToken: lease.fencingToken,
        brainGen: lease.brainGen,
        turnId: 'turn-1',
        callId,
        idempotencyKey: computeToolIdempotencyKey(lease.leaseId, 'turn-1', callId),
        canonicalName: 'read_file',
        arguments: args,
        argsSha256,
        attestation: {
          kind: 'schema_filtered_hook',
          argsSha256,
          observedAt: new Date(now).toISOString(),
        },
      })
      assert.equal(res.status, 'ok', `call ${i} failed: ${res.errorCode} ${res.errorMessage}`)
    }
    assert.ok(broker.walEntryCount <= 3, `WAL size (${broker.walEntryCount}) must stay within cap 3`)
    assert.ok(broker.fallbackSpillByteCount <= 512, `fallbackSpillBytes (${broker.fallbackSpillByteCount}) must stay within 512B`)

    // Closing lease automatically removes its policy from ToolBrokerServer
    leaseMgr.closeLease(lease.leaseId)
    assert.equal(broker.policyCount, 0)
    assert.equal(broker.getPolicy(lease.leaseId), null)

    // Non-terminal disconnect keeps policy; terminal disconnect removes policy
    const lease2 = leaseMgr.issueLease({
      execEnvId: 'env-p02',
      incarnationId: 'inc-1',
      sessionKey: 'sess:p02',
    })
    broker.setPolicy(lease2.leaseId, normalPolicy)
    broker.markLeaseDisconnected(lease2.leaseId, 'session_stopped')
    assert.equal(broker.policyCount, 1)
    broker.markLeaseDisconnected(lease2.leaseId, 'session_destroyed')
    assert.equal(broker.policyCount, 0)

    // ExecEnvLeaseManager enforces maxClosedLeases and TTL pruning on subsequent issuances
    for (let i = 0; i < 5; i++) {
      const l = leaseMgr.issueLease({
        execEnvId: 'env-p02',
        incarnationId: 'inc-1',
        sessionKey: `sess:rot-${i}`,
      })
      leaseMgr.closeLease(l.leaseId)
    }
    assert.ok(leaseMgr.leaseCount <= 3, `closed lease tombstones (${leaseMgr.leaseCount}) must be bounded`)
    now += 2_000
    assert.ok(leaseMgr.pruneClosedLeases(0) >= 1)
    // Only the still-active lease2 remains until explicitly destroyed or expired
    assert.equal(leaseMgr.leaseCount, 1)
    assert.equal(leaseMgr.deleteSessionLeases('sess:p02'), 1)
    assert.equal(leaseMgr.leaseCount, 0)

    await broker.shutdown()
  })

  it('resets CodexRpcTransport state and detaches stdio on SIGKILL close timeout and bounds stdout buffer overflow', async () => {
    const oldGrace = process.env.OPENCLAUDE_RUNNER_SHUTDOWN_GRACE_MS
    const oldFinal = process.env.OPENCLAUDE_RUNNER_SHUTDOWN_FINAL_DRAIN_MS
    process.env.OPENCLAUDE_RUNNER_SHUTDOWN_GRACE_MS = '5'
    process.env.OPENCLAUDE_RUNNER_SHUTDOWN_FINAL_DRAIN_MS = '5'
    try {
      let stdoutDestroyed = false
      let stderrDestroyed = false
      const kills: string[] = []
      let unrefCalled = false
      const stuckProc = Object.assign(new EventEmitter(), {
        pid: 0,
        killed: false,
        exitCode: null,
        signalCode: null,
        stdout: Object.assign(new EventEmitter(), {
          destroy: () => {
            stdoutDestroyed = true
          },
        }),
        stderr: Object.assign(new EventEmitter(), {
          destroy: () => {
            stderrDestroyed = true
          },
        }),
        kill: (sig?: string) => {
          kills.push(sig ?? 'SIGTERM')
          stuckProc.killed = true
          return true
        },
        unref: () => {
          unrefCalled = true
        },
      })

      let pendingRejected = false
      let completerRejected = false
      let drainResolved = false
      let launchCleaned = false
      let hermeticCleaned = false

      const host = {
        opts: { sessionKey: 'agent:main:webchat:dm:codex-p0' },
        proc: stuckProc,
        shuttingDown: false,
        attached: true,
        initialized: true,
        activeTurnId: 'turn-stuck',
        currentCollabAgentPolicy: undefined,
        currentTurnCompleter: {
          resolve: () => {},
          reject: () => {
            completerRejected = true
          },
        },
        pendingNativeCompaction: null,
        pendingRetryAbort: null,
        pending: new Map([
          [
            1,
            {
              resolve: () => {},
              reject: () => {
                pendingRejected = true
              },
              method: 'turn/start',
            },
          ],
        ]),
        queue: [],
        stdoutBuf: '{"partial":true',
        emittedToolUseIds: new Set(['t1']),
        activeTurnTotal: { totalTokens: 10 },
        currentTurnUsage: { totalTokens: 10 },
        nativeContext: { abort: () => {} },
        _preheatGeneration: 0,
        _preheatPromise: null,
        _preheatedSignature: null,
        _unannouncedPreheatThread: false,
        _spawnPromise: null,
        resolveOutputDrain: () => {
          drainResolved = true
        },
        lastActivityAt: 0,
        clearSessionId: () => {},
        settleAllPendingUserInputs: () => {},
        clearPendingUserInputs: () => {},
        resetInitializedState: () => {
          host.initialized = false
        },
        resetCallUsageAttribution: () => {},
        cleanupLaunchOverrides: () => {
          launchCleaned = true
        },
        cleanupHermeticDir: () => {
          hermeticCleaned = true
        },
        handleLine: () => {},
      } as unknown as CodexRpcTransportHost

      await codexShutdown.call(host)
      assert.deepEqual(kills, ['SIGTERM', 'SIGKILL'])
      assert.equal(stdoutDestroyed, true)
      assert.equal(stderrDestroyed, true)
      assert.equal(unrefCalled, true)
      assert.equal(host.proc, null)
      assert.equal(host.shuttingDown, false)
      assert.equal(host.initialized, false)
      assert.equal(host.attached, false)
      assert.equal(host.activeTurnId, null)
      assert.equal(host.stdoutBuf, '')
      assert.equal(host.pending.size, 0)
      assert.equal(host.currentTurnCompleter, null)
      assert.equal(pendingRejected, true)
      assert.equal(completerRejected, true)
      assert.equal(drainResolved, true)
      assert.equal(launchCleaned, true)
      assert.equal(hermeticCleaned, true)

      // Stdout overflow guard kills runaway stdout line and fails pending RPCs instead of growing unboundedly
      let overflowErr: Error | null = null
      let overflowKill = false
      const overflowProc = Object.assign(new EventEmitter(), {
        pid: 0,
        stdout: Object.assign(new EventEmitter(), { destroy: () => {} }),
        stderr: Object.assign(new EventEmitter(), { destroy: () => {} }),
        kill: () => {
          overflowKill = true
          return true
        },
      })
      host.proc = overflowProc as never
      host.pending.set(2, {
        resolve: () => {},
        reject: (e: Error) => {
          overflowErr = e
        },
        method: 'turn/start',
      })
      consumeCodexStdoutChunk(host, overflowProc as never, Buffer.from('A'.repeat(128), 'utf8'), 64)
      assert.equal(host.stdoutBuf, '')
      assert.equal(overflowKill, true)
      assert.match((overflowErr as Error | null)?.message ?? '', /CODEX_STDOUT_BUFFER_OVERFLOW/)
    } finally {
      if (oldGrace === undefined) delete process.env.OPENCLAUDE_RUNNER_SHUTDOWN_GRACE_MS
      else process.env.OPENCLAUDE_RUNNER_SHUTDOWN_GRACE_MS = oldGrace
      if (oldFinal === undefined) delete process.env.OPENCLAUDE_RUNNER_SHUTDOWN_FINAL_DRAIN_MS
      else process.env.OPENCLAUDE_RUNNER_SHUTDOWN_FINAL_DRAIN_MS = oldFinal
    }
  })
})
