/**
 * OCV5-1180 — Protocol & Gateway single-source error code truth:
 *   1. Live stream (`terminalErrorCodeForClient`) and Master sink tape (`errorCode`)
 *      share one terminal error code resolution (no live `upstream_failed` vs refresh `ENGINE_ERROR` split).
 *   2. Sticky Antigravity failover discards buffered `API Error:` frames before backup retry.
 *   3. `handleRunnerExitEvent` (150ms) preserves specific retained admission/runner errors
 *      recorded by `handleRunnerErrorEvent` (200ms) instead of overwriting with `RUNNER_CRASHED`.
 *   4. `autoResumeFromHello` emits `interrupted: 'service_restart'` ONLY for genuine service restarts
 *      (or codeless interrupts), and forwards normalized `errorCode` with `reconcile: 'interrupted'`
 *      for real crashes.
 */
import * as assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import {
  formatAntigravityFailoverNotice,
  normalizeTurnErrorCode,
  type OutboundError,
  type OutboundMessage,
} from '@openclaude/protocol'
import type { OpenClaudeConfig } from '@openclaude/storage'
import { WebSocket } from 'ws'
import { CcbAdapter } from '../engine/ccbAdapter.js'
import type { EngineCreateOpts } from '../engine/registry.js'
import { createLeaderStreamController, createLiveWechatChannel } from '../inbound/leaderStream.js'
import { buildLeaderSubmitOptions } from '../inbound/finalizeInbound.js'
import { finalizeSubmitReplayAndState } from '../session/submitLifecycle.js'
import type { InboundDispatchHost, OutboundFrameBuilders } from '../inbound/types.js'
import { persistCompletedTurnResult } from '../session/turnCompletedPersist.js'
import { createTurnAttemptState, type TurnAttemptParams, type TurnRunnerDeps } from '../session/turnState.js'
import {
  handleRunnerErrorEvent,
  handleRunnerExitEvent,
  persistTerminalSnapshotFlow,
  requestTerminalPersistenceFlow,
} from '../session/turnTerminal.js'
import {
  _tapeErrorCodeForGenericFailure,
  type AgentSession,
  lookupRecentTerminalEntry,
  recordRecentTerminal,
  SessionManager,
} from '../sessionManager.js'
import { _wireTerminalCodeForTape } from '../session/sessionUtils.js'
import type { SubprocessRunner } from '../subprocessRunner.js'
import {
  _buildEngineErrorFrame,
  _buildTurnStatusFrame,
  _inheritOutboundRouting,
} from '../turnFrames.js'
import { autoResumeFromHello } from '../wsAutoResume.js'
import type { WsConnectionHost } from '../wsFrameDelivery.js'
import { MinimalPrivacyRunner } from './fixtures/minimalPrivacyRunner.js'

function makeDummyConfig(): OpenClaudeConfig {
  return {
    version: 1,
    gateway: { bind: '127.0.0.1', port: 0, accessToken: '' },
    auth: { mode: 'subscription', claudeCodePath: '' },
    sessions: { dbPath: '' },
  } as unknown as OpenClaudeConfig
}

class DummyRunner extends MinimalPrivacyRunner {
  isRunning = false
  lastActivityAt = Date.now()
  interrupt(): boolean {
    return false
  }
  async shutdown(): Promise<void> {
    this.isRunning = false
  }
  clearSessionId(): void {}
  async waitForOutputDrain(): Promise<void> {}
  async submit(): Promise<void> {}
}

function makeDummySession(sessionKey = 'agent:main:webchat:dm:ocv5-1180'): AgentSession {
  const runner = new DummyRunner()
  const adapter = new CcbAdapter({} as EngineCreateOpts, runner as unknown as SubprocessRunner)
  return {
    sessionKey,
    agentId: 'main',
    channel: 'webchat',
    userId: 'u-1180',
    peerId: 'ocv5-1180',
    title: 'OCV5-1180',
    startedAt: Date.now(),
    runner: adapter,
    ccbSessionId: 'ccb-1180',
    lock: Promise.resolve(),
    lastUsedAt: Date.now(),
    totalCostUSD: 0,
    totalInputTokens: 0,
    totalOutputTokens: 0,
    totalCacheReadTokens: 0,
    totalCacheCreationTokens: 0,
    turns: 1,
    _lastCcbCumulativeCost: 0,
    toolUseIdToName: new Map(),
    executionTarget: { kind: 'local' },
    providerTag: 'ccb',
  } as unknown as AgentSession
}

function makeTurnDeps(
  persistedPayloads: Array<Record<string, unknown>>,
  plannedRestart = false,
): { deps: TurnRunnerDeps; tracked: Array<Promise<unknown>> } {
  const tracked: Array<Promise<unknown>> = []
  const deps: TurnRunnerDeps = {
    terminalRequestGraceMs: () => 5,
    trackPersistence: (p) => {
      tracked.push(p)
    },
    awaitBoundedOutputDrain: async () => {},
    shouldClassifyExitAsServiceRestart: () => plannedRestart,
    drainPendingAgentGroups: () => [],
    settleDrainedOwnerGroups: () => {},
    markResumeRejectedFromError: () => [],
    forgetResumeEntry: () => {},
    saveResumeMap: () => {},
    persistServerAuthoredTurnOutcome: async (payload) => {
      persistedPayloads.push(payload)
      return 'acked'
    },
    toEngineErrorEvent: (event) => event as never,
    wireTerminalCodeForTape: _wireTerminalCodeForTape,
    tapeErrorCodeForGenericFailure: _tapeErrorCodeForGenericFailure,
    classifyRunError: () => ({ code: 'unknown' }),
    isNativeEngineTransientContinuationSafe: () => false,
    isTransientContinuationSafe: () => false,
    normalizeAssistantOutputUiFences: (x) => x,
    emptyCompletedTurnAssistantText: ({ assistantText }) => assistantText,
    shouldFailClosedEmptyModelTurn: () => false,
    applyPlatformCostIfMissing: async () => null,
    applyEfficiencyToolObservation: () => {},
    enrichContextPressure: (p) => p,
    recordTurnContextWatermarkForAutoCompact: () => {},
    isSafeUniversalOverflowSummary: () => false,
    hasCompactableSessionHistory: async () => false,
    createSafeUniversalOverflowRetryError: (m) => new Error(m),
    recordTurnUsage: () => true,
    mapTurnTerminalStatus: () => 'crashed',
  }
  return { deps, tracked }
}

function makeTurnParams(
  session: AgentSession,
  events: Array<Record<string, unknown>>,
  clientMessageId = 'm-cmid-1180',
): TurnAttemptParams {
  return {
    session,
    userTextOrBlocks: 'hello',
    onEvent: (e) => {
      events.push(e as unknown as Record<string, unknown>)
    },
    clientMessageId,
    turnKey: 'a'.repeat(64),
    requestId: 'b'.repeat(32),
    traceId: 'c'.repeat(32),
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
    prevTurns: 0,
    prevLastCcbCost: 0,
    turnStartTime: Date.now(),
  }
}

describe('OCV5-1180 — live wire and tape share single terminal error code source', () => {
  it('unclassified generic result error emits engine_error on live wire matching tape ENGINE_ERROR (no upstream_failed split)', async () => {
    const session = makeDummySession()
    session.channel = 'auto-dream' // skip sqlite FTS write in unit test while exercising webchat sink on separate call
    const webchatSession = makeDummySession()
    // Keep _turnInternalCompact false & channel webchat; FTS catches async errors safely, or stub channel
    const payloads: Array<Record<string, unknown>> = []
    const events: Array<Record<string, unknown>> = []
    const { deps } = makeTurnDeps(payloads)
    const state = createTurnAttemptState(
      () => {},
      () => {},
    )
    const params = makeTurnParams(webchatSession, events, 'm-generic-err')

    const out = await persistCompletedTurnResult({
      state,
      params,
      deps,
      result: {
        usage: {
          cost: 0,
          inputTokens: 10,
          outputTokens: 0,
          cacheReadTokens: 0,
          cacheCreationTokens: 0,
          totalTokens: 10,
        },
        assistantText: '',
        thinkingText: '',
        assistantSegments: [],
        thinkingSegments: [],
        tools: [],
        runtimeEvents: [],
        stopReason: null,
        numTurns: 1,
        isError: true,
        errorDetail: 'TypeError: unexpected internal engine failure',
        staleResumeId: false,
        phantomSignals: { apiState: 'called', skipReason: null },
      },
      terminalOverride: null,
    })

    assert.equal(payloads.length, 1)
    assert.equal(payloads[0]!.errorCode, 'ENGINE_ERROR')
    assert.equal(out.terminalErrorCodeForClient, 'engine_error')
    assert.equal(
      normalizeTurnErrorCode(payloads[0]!.errorCode),
      out.terminalErrorCodeForClient,
    )

    const wireFrame = _buildEngineErrorFrame(
      {
        sessionKey: webchatSession.sessionKey,
        channel: 'webchat',
        peer: { id: webchatSession.peerId, kind: 'dm' },
        clientMessageId: 'm-generic-err',
      },
      {
        kind: 'error',
        error: out.terminalErrorForClient ?? 'boom',
        errorCode: out.terminalErrorCodeForClient,
      },
    )
    assert.equal(wireFrame.code, 'engine_error')
    assert.deepEqual(lookupRecentTerminalEntry(webchatSession, 'm-generic-err'), {
      clientMessageId: 'm-generic-err',
      outcome: 'crashed',
      errorCode: 'ENGINE_ERROR',
    })
    void session
  })

  it('persistCompletedTurnResult enforces monotonic turnIndex >= prevTurns + 1 when an adapter omits turns increment on error', async () => {
    const webchatSession = makeDummySession()
    webchatSession.turns = 1
    const payloads: Array<Record<string, unknown>> = []
    const events: Array<Record<string, unknown>> = []
    const { deps } = makeTurnDeps(payloads)
    const state = createTurnAttemptState(
      () => {},
      () => {},
    )
    const params = makeTurnParams(webchatSession, events, 'm-turn2-err')
    params.prevTurns = 1

    await persistCompletedTurnResult({
      state,
      params,
      deps,
      result: {
        usage: {
          cost: 0,
          inputTokens: 100,
          outputTokens: 50,
          cacheReadTokens: 0,
          cacheCreationTokens: 0,
          totalTokens: 150,
        },
        assistantText: 'completed answer before trailing error',
        thinkingText: '',
        assistantSegments: [],
        thinkingSegments: [],
        tools: [],
        runtimeEvents: [],
        stopReason: 'error',
        numTurns: 1,
        isError: true,
        errorDetail: 'high demand',
        staleResumeId: false,
        phantomSignals: { apiState: 'called', skipReason: null },
      },
      terminalOverride: null,
    })

    assert.equal(webchatSession.turns, 2)
    assert.equal(payloads.length, 1)
    assert.equal(payloads[0]!.turnIndex, 2)
    assert.equal((payloads[0]!.usage as { turn?: number }).turn, 2)
  })

  it('NO_RESPONSE / LIVENESS_TIMEOUT terminalOverride propagates exact code to live client instead of degrading to undefined', async () => {
    for (const rawOverrideCode of [
      'NO_RESPONSE',
      'PHANTOM_TURN',
      'LIVENESS_TIMEOUT',
      'IDLE_TIMEOUT',
      'MODEL_AUTHORITY_EXPIRED',
      'TURN_LIMIT',
    ] as const) {
      const session = makeDummySession()
      const payloads: Array<Record<string, unknown>> = []
      const { deps } = makeTurnDeps(payloads)
      const state = createTurnAttemptState(
        () => {},
        () => {},
      )
      const params = makeTurnParams(session, [], `m-${rawOverrideCode.toLowerCase()}`)
      const out = await persistCompletedTurnResult({
        state,
        params,
        deps,
        result: {
          usage: {
            cost: 0,
            inputTokens: 5,
            outputTokens: 0,
            cacheReadTokens: 0,
            cacheCreationTokens: 0,
            totalTokens: 5,
          },
          assistantText: '',
          thinkingText: '',
          assistantSegments: [],
          thinkingSegments: [],
          tools: [],
          runtimeEvents: [],
          stopReason: null,
          numTurns: 1,
          isError: false,
          staleResumeId: false,
          phantomSignals: { apiState: 'called', skipReason: null },
        },
        terminalOverride: {
          status: 'crashed',
          reason: `override ${rawOverrideCode}`,
          errorCode: rawOverrideCode,
          waiveReason: 'no_response',
        },
      })
      assert.equal(payloads[0]!.errorCode, rawOverrideCode)
      assert.equal(out.terminalErrorCodeForClient, normalizeTurnErrorCode(rawOverrideCode))
    }
  })
})

describe('OCV5-1180 — sticky Antigravity failover clears pending API Error buffer', () => {
  function buildStreamHarness() {
    const delivered: Array<Record<string, unknown>> = []
    const session = makeDummySession()
    const out: OutboundMessage & { _userId?: string } = {
      type: 'outbound.message',
      sessionKey: session.sessionKey,
      channel: 'webchat',
      peer: { id: session.peerId, kind: 'dm' },
      clientMessageId: 'm-failover-1',
      blocks: [],
      isFinal: false,
      traceId: 'd'.repeat(32),
      _userId: 'u-1180',
    }
    const host = {
      deliver: (frame: unknown) => {
        delivered.push(frame as Record<string, unknown>)
      },
      flushCcbLocalAgentPendingOnFinalize: () => {},
      _runLog: {
        complete: () => {},
      },
      _updateWechatIdempotency: () => {},
      _seenIdempotencyKeys: new Set<string>(),
      log: { warn: () => {}, error: () => {}, info: () => {} },
    } as unknown as InboundDispatchHost
    const frameBuilders = {
      buildApiErrorBlockFrame: (input: {
        code: OutboundError['code']
        message: string
        detail: string
      }): OutboundError & { _userId?: string } => ({
        type: 'outbound.error',
        ..._inheritOutboundRouting(out),
        code: input.code,
        message: input.message,
        detail: input.detail,
        isFinal: false,
      }),
      buildTurnStatusFrame: (status: Parameters<typeof _buildTurnStatusFrame>[1]) =>
        _buildTurnStatusFrame(_inheritOutboundRouting(out), status),
      buildEngineErrorFrame: (e: Parameters<typeof _buildEngineErrorFrame>[1]) =>
        _buildEngineErrorFrame(_inheritOutboundRouting(out), e),
    } as unknown as OutboundFrameBuilders
    const liveWechat = createLiveWechatChannel(host, undefined, out, 'd'.repeat(32))
    const stream = createLeaderStreamController({
      host,
      frame: {
        type: 'inbound.message',
        agentId: 'main',
        channel: 'webchat',
        peer: { id: session.peerId, kind: 'dm' },
        content: { text: 'hi' },
      } as never,
      liveWechatAdapter: false,
      session,
      sessionKey: session.sessionKey,
      out,
      liveWechat,
      activeRemoteSwarmRuntime: null,
      currentRun: {} as never,
      frameBuilders,
      onToolResultBlock: () => {},
      makePeerKey: (u, c, p) => `${u}:${c}:${p}`,
      isBlockingUserInputTool: () => false,
      permissionRequestExpiresAt: () => Date.now() + 60_000,
      scheduleDisconnectedAskUserDetach: () => false,
      emptyCompletedTurnNotice: '（空回复）',
      hasPlatedAssistantOutput: ({ blocks, extraText }) =>
        blocks.length > 0 || Boolean(extraText && extraText.trim().length > 0),
    })
    return { stream, delivered }
  }

  it('discardPendingApiError clears buffered API Error so backup model output and final deliver without red card', () => {
    const { stream, delivered } = buildStreamHarness()

    // Primary attempt emits an API Error block, then fails over before terminal delivery
    stream.onLeaderEvent({
      kind: 'block',
      block: { kind: 'text', text: 'API Error: 503 upstream overloaded' },
    })
    assert.equal(delivered.some((f) => f.type === 'outbound.error'), false)

    // Inbound failover clears the pending API Error buffer before switching to backup model
    stream.discardPendingApiError()

    // Backup model streams real answer and finishes cleanly
    stream.onLeaderEvent({
      kind: 'block',
      block: { kind: 'text', text: '备用模型成功回复' },
    })
    stream.onLeaderEvent({
      kind: 'final',
      meta: { inputTokens: 12, outputTokens: 8, totalTokens: 20, cost: 0, turn: 1 },
    })
    assert.equal(stream.deliverPendingApiErrorTerminal(), false)

    assert.equal(delivered.some((f) => f.type === 'outbound.error'), false)
    const textFrames = delivered.filter(
      (f) => f.type === 'outbound.message' && Array.isArray(f.blocks) && f.blocks.length > 0,
    )
    assert.equal(textFrames.length, 1)
    assert.equal((textFrames[0]!.blocks as Array<{ text: string }>)[0]!.text, '备用模型成功回复')
    assert.equal(delivered.some((f) => f.type === 'outbound.message' && f.isFinal === true), true)
    assert.equal(stream.getTurnOutcome().turnErrored, false)
    assert.equal(stream.getTurnOutcome().autoDreamHasCanonicalApiError, false)
  })

  it('sticky failover turn_status working notice also clears buffered API Error', () => {
    const { stream, delivered } = buildStreamHarness()
    stream.onLeaderEvent({
      kind: 'block',
      block: { kind: 'text', text: 'API Error: 429 Too Many Requests' },
    })
    const notice = formatAntigravityFailoverNotice({
      fromModel: 'ag-primary',
      toModel: 'ag-backup',
      reason: 'rate_limit',
    })
    stream.onLeaderEvent({
      kind: 'turn_status',
      status: { status: 'working', detail: notice },
    })
    stream.onLeaderEvent({
      kind: 'block',
      block: { kind: 'text', text: '切模后正常输出' },
    })
    stream.onLeaderEvent({ kind: 'final' })
    assert.equal(stream.deliverPendingApiErrorTerminal(), false)
    assert.equal(delivered.some((f) => f.type === 'outbound.error'), false)
  })

  it('defers replayLifecycle unhandled error during sticky failover so backup success emits zero error frames and one final', async () => {
    const session = makeDummySession('agent:main:webchat:dm:peer_failover_lifecycle')
    const { stream, delivered } = buildStreamHarness()
    let beginCount = 0
    let endCount = 0
    let replayTerminalized = false
    let runtimeFailoverAttempted = false
    let activeSession = session
    let failoverCtrl: { flushDeferredFailure: (err: unknown) => void } | undefined

    const hostStub = {
      _outboundRing: {
        beginActiveTurn: () => {
          beginCount++
        },
        endActiveTurn: () => {
          endCount++
          return 0
        },
      },
      _recordRingEvictions: () => {},
    } as unknown as InboundDispatchHost

    const submitOpts = buildLeaderSubmitOptions({
      host: hostStub,
      frame: {
        type: 'inbound.message',
        agentId: 'main',
        channel: 'webchat',
        peer: { id: 'peer_failover_lifecycle', kind: 'dm' },
        content: { text: 'hello' },
      } as never,
      agent: { id: 'main' } as never,
      session,
      sessionKey: session.sessionKey,
      turnOpts: {
        safeClientMessageId: 'm-failover-clean-1',
        safeServiceTier: undefined,
      } as never,
      teamMode: false,
      turnReadOnly: false,
      emitContextRebuilt: () => {},
      onLeaderEvent: stream.onLeaderEvent,
      getTurnOutcome: stream.getTurnOutcome,
      markReplayTerminalized: () => {
        replayTerminalized = true
      },
      settleInboundTurnEndPermissions: () => {},
      failoverReplay: {
        shouldDeferUnhandledError: () =>
          !runtimeFailoverAttempted &&
          !stream.getTurnOutcome().turnErrored &&
          stream.getTurnOutcome().leaderFinalCount === 0,
        getActiveSession: () => activeSession,
        onController: (ctrl) => {
          failoverCtrl = ctrl
        },
      },
    })

    const cleanupDeps = {
      isIdleCompactRejected: () => false,
      boxTurnMayIdle: () => false,
      writeIdleCandidate: () => {},
      currentIdleSource: () => undefined,
    } as never

    // Attempt 1: starts, throws zero-output recoverable error in submit finally
    submitOpts.replayLifecycle!.onStart()
    const primaryErr = new Error('HTTP 503 Service Unavailable')
    finalizeSubmitReplayAndState({
      session,
      opts: submitOpts as never,
      replayLifecycleStarted: true,
      unhandledTurnError: primaryErr,
      logicalTurnAbort: new AbortController(),
      queueTurn: false,
      deps: cleanupDeps,
    })

    assert.equal(beginCount, 1)
    assert.equal(endCount, 0, 'ring must stay open across failover switch')
    assert.equal(replayTerminalized, false)
    assert.equal(delivered.some((f) => f.type === 'outbound.error'), false)
    assert.equal(delivered.some((f) => f.isFinal === true), false)

    // Outer loop switches to backup session & runs Attempt 2 to completion
    runtimeFailoverAttempted = true
    activeSession = makeDummySession('agent:main:webchat:dm:peer_failover_lifecycle')
    submitOpts.replayLifecycle!.onStart()
    stream.onLeaderEvent({
      kind: 'block',
      block: { kind: 'text', text: '备用模型完整回答' },
    })
    stream.onLeaderEvent({
      kind: 'final',
      meta: { inputTokens: 10, outputTokens: 6, totalTokens: 16, cost: 0, turn: 1 },
    })
    finalizeSubmitReplayAndState({
      session: activeSession,
      opts: submitOpts as never,
      replayLifecycleStarted: true,
      unhandledTurnError: undefined,
      logicalTurnAbort: new AbortController(),
      queueTurn: false,
      deps: cleanupDeps,
    })
    failoverCtrl?.flushDeferredFailure(undefined)

    assert.equal(beginCount, 1, 'must not double-open active turn ring')
    assert.equal(endCount, 1, 'must close active turn ring once after backup succeeds')
    assert.equal(stream.getTurnOutcome().turnErrored, false)
    assert.equal(delivered.filter((f) => f.type === 'outbound.error').length, 0)
    assert.equal(delivered.filter((f) => f.isFinal === true).length, 1)

    // Record completion as inboundDispatch finally does, and verify WS reconnect sees turn_completed
    const sm = new SessionManager(makeDummyConfig())
    sm.beginClientTurn(session)
    sm.endClientTurn(session, 'completed', 'm-failover-clean-1')
    assert.equal(lookupRecentTerminalEntry(session, 'm-failover-clean-1')?.outcome, 'completed')
  })
})

describe('OCV5-1180 — handleRunnerErrorEvent (200ms) vs handleRunnerExitEvent (150ms) timer race', () => {
  it('preserves specific admission errorCode from handleRunnerErrorEvent when 150ms exit timer fires first', async () => {
    const session = makeDummySession()
    const payloads: Array<Record<string, unknown>> = []
    const events: Array<Record<string, unknown>> = []
    const { deps, tracked } = makeTurnDeps(payloads, false)
    const state = createTurnAttemptState(
      () => {},
      () => {},
    )
    const params = makeTurnParams(session, events, 'm-race-cap')
    state.persistTerminalSnapshot = (status, reason, errorCode, settleAfter, waiveReason) =>
      persistTerminalSnapshotFlow({
        state,
        params,
        deps,
        status,
        reason,
        errorCode,
        settleAfter,
        waiveReason,
      })
    state.requestTerminalPersistence = (status, reason, errorCode, waiveReason) =>
      requestTerminalPersistenceFlow({
        state,
        params,
        deps,
        status,
        reason,
        errorCode,
        waiveReason,
      })

    const admissionErr = Object.assign(
      new Error('REMOTE_NODE_PROFILE_CAPACITY_EXHAUSTED: profile cap=4 active=4'),
      { code: 'REMOTE_NODE_PROFILE_CAPACITY_EXHAUSTED' },
    )
    handleRunnerErrorEvent(state, params, deps, admissionErr)
    handleRunnerExitEvent(state, params, deps, { code: 126, signal: null, crashed: true })

    await Promise.all(tracked)

    assert.equal(payloads.length, 1)
    assert.equal(payloads[0]!.errorCode, 'REMOTE_NODE_PROFILE_CAPACITY_EXHAUSTED')
    assert.match(String(payloads[0]!.errorDetail), /REMOTE_NODE_PROFILE_CAPACITY_EXHAUSTED/)
    const errEv = events.find((e) => e.kind === 'error')
    assert.equal(errEv?.errorCode, 'remote_node_profile_capacity_exhausted')
  })

  it('preserves IDLE_TIMEOUT waiveReason when unplanned SIGKILL exit fires before summary finishes, persisting once', async () => {
    const session = makeDummySession()
    const payloads: Array<Record<string, unknown>> = []
    const events: Array<Record<string, unknown>> = []
    const { deps, tracked } = makeTurnDeps(payloads, false)
    deps.terminalRequestGraceMs = () => 400
    const state = createTurnAttemptState(
      () => {},
      () => {},
    )
    let resolveLateSummary!: () => void
    state.turn = {
      finalized: false,
      summary: new Promise<never>((resolve) => {
        resolveLateSummary = () => resolve({} as never)
      }),
      getPartialSnapshot: () => ({
        assistantText: '部分输出',
        thinkingText: '',
        completedTools: [],
        assistantSegments: [],
        thinkingSegments: [],
        runtimeEvents: [],
      }),
    } as never
    const params = makeTurnParams(session, events, 'm-idle-waive-race')
    state.persistTerminalSnapshot = (status, reason, errorCode, settleAfter, waiveReason) =>
      persistTerminalSnapshotFlow({
        state,
        params,
        deps,
        status,
        reason,
        errorCode,
        settleAfter,
        waiveReason,
      })
    state.requestTerminalPersistence = (status, reason, errorCode, waiveReason) =>
      requestTerminalPersistenceFlow({
        state,
        params,
        deps,
        status,
        reason,
        errorCode,
        waiveReason,
      })

    // 1) Watchdog requests IDLE_TIMEOUT with automatic waiver
    const reqP = state.requestTerminalPersistence(
      'interrupted',
      '本轮长时间无新进展，已自动免单停止。',
      'IDLE_TIMEOUT',
      'idle_timeout',
    )
    // 2) Unplanned SIGKILL exit arrives before grace period / summary completes
    handleRunnerExitEvent(state, params, deps, { code: null, signal: 'SIGKILL', crashed: true })
    await new Promise((r) => setTimeout(r, 180))
    resolveLateSummary()
    await reqP
    await Promise.all(tracked)

    assert.equal(payloads.length, 1, 'must persist exactly one terminal tape')
    assert.equal(payloads[0]!.status, 'interrupted')
    assert.equal(payloads[0]!.errorCode, 'IDLE_TIMEOUT')
    assert.equal(payloads[0]!.waiveReason, 'idle_timeout')
  })
})

describe('OCV5-1180 — autoResumeFromHello recent-terminal errorCode truthfulness', () => {
  function makeResumeHost(session: AgentSession) {
    const sent: Array<Record<string, unknown>> = []
    const ws = {
      readyState: WebSocket.OPEN,
      send: (raw: string) => {
        sent.push(JSON.parse(raw) as Record<string, unknown>)
      },
      once: () => {},
    } as unknown as WebSocket
    const host = {
      getWsUserId: () => 'u-1180',
      log: { info: () => {}, warn: () => {}, error: () => {} },
      sessions: {
        getByKey: (key: string) => (key === session.sessionKey ? session : undefined),
        getResumableKeys: () => [],
      },
      clientsByPeer: new Map(),
      _activeTurnReplaysServed: new WeakMap(),
      _outboundRing: {
        peekReplay: () => ({ ok: true, sent: [], to: 0, evicted: 0 }),
        peekActiveTurnReplay: () => ({ ok: true, sent: [], to: 0, evicted: 0 }),
      },
      _recordRingEvictions: () => {},
      _pendingPermissions: new Map(),
      lastActiveChannel: new Map(),
    } as unknown as WsConnectionHost
    return { host, ws, sent }
  }

  it('emits reconcile: interrupted + real normalized errorCode (WITHOUT service_restart) for crashed turns', async () => {
    const session = makeDummySession('agent:main:webchat:dm:peer_crash')
    recordRecentTerminal(session, 'm-crashed-auth', 'crashed', 'UPSTREAM_401')
    const { host, ws, sent } = makeResumeHost(session)

    await autoResumeFromHello.call(
      host,
      [
        {
          peerId: 'peer_crash',
          agentId: 'main',
          inFlight: true,
          lastFrameSeq: 0,
          inFlightClientMessageId: 'm-crashed-auth',
        },
      ],
      ws,
    )

    const finalFrame = sent.find((f) => f.type === 'outbound.message' && f.isFinal === true)
    assert.ok(finalFrame)
    assert.equal(finalFrame.clientMessageId, 'm-crashed-auth')
    assert.deepEqual(finalFrame.meta, {
      reconcile: 'interrupted',
      errorCode: 'auth_error',
      clientMessageId: 'm-crashed-auth',
    })
  })

  it('keeps interrupted: service_restart ONLY for SERVICE_RESTART or codeless interrupted turns', async () => {
    const session = makeDummySession('agent:main:webchat:dm:peer_restart')
    recordRecentTerminal(session, 'm-planned-restart', 'interrupted', 'SERVICE_RESTART')
    recordRecentTerminal(session, 'm-codeless-interrupt', 'interrupted')
    recordRecentTerminal(session, 'm-oom-sigkill', 'interrupted', 'RUNNER_CRASHED')

    for (const [cmid, expectedMeta] of [
      [
        'm-planned-restart',
        {
          reconcile: 'interrupted',
          interrupted: 'service_restart',
          clientMessageId: 'm-planned-restart',
        },
      ],
      [
        'm-codeless-interrupt',
        {
          reconcile: 'interrupted',
          interrupted: 'service_restart',
          clientMessageId: 'm-codeless-interrupt',
        },
      ],
      [
        'm-oom-sigkill',
        {
          reconcile: 'interrupted',
          errorCode: 'runner_crashed',
          clientMessageId: 'm-oom-sigkill',
        },
      ],
    ] as const) {
      const { host, ws, sent } = makeResumeHost(session)
      await autoResumeFromHello.call(
        host,
        [
          {
            peerId: 'peer_restart',
            agentId: 'main',
            inFlight: true,
            lastFrameSeq: 0,
            inFlightClientMessageId: cmid,
          },
        ],
        ws,
      )
      const finalFrame = sent.find((f) => f.type === 'outbound.message' && f.isFinal === true)
      assert.ok(finalFrame, cmid)
      assert.deepEqual(finalFrame.meta, expectedMeta, cmid)
    }
  })

  it('SessionManager.endClientTurn preserves pre-recorded crashed outcome & errorCode', () => {
    const sm = new SessionManager(makeDummyConfig())
    const session = makeDummySession('agent:main:webchat:dm:peer_end')
    sm.beginClientTurn(session)
    recordRecentTerminal(
      session,
      'm-pre-recorded',
      'crashed',
      'REMOTE_NODE_PROFILE_CAPACITY_EXHAUSTED',
    )
    sm.endClientTurn(session, 'errored', 'm-pre-recorded', 'ENGINE_ERROR')
    assert.deepEqual(lookupRecentTerminalEntry(session, 'm-pre-recorded'), {
      clientMessageId: 'm-pre-recorded',
      outcome: 'crashed',
      errorCode: 'REMOTE_NODE_PROFILE_CAPACITY_EXHAUSTED',
    })

    sm.beginClientTurn(session)
    sm.endClientTurn(session, 'errored', 'm-direct-throw', 'UPSTREAM_429')
    assert.deepEqual(lookupRecentTerminalEntry(session, 'm-direct-throw'), {
      clientMessageId: 'm-direct-throw',
      outcome: 'crashed',
      errorCode: 'UPSTREAM_429',
    })
  })

  it('evicted completed and failed turns (>8 newer turns) emit reconcile: interrupted WITHOUT service_restart', async () => {
    const session = makeDummySession('agent:main:webchat:dm:peer_evicted')
    recordRecentTerminal(session, 'm-old-completed', 'completed')
    recordRecentTerminal(session, 'm-old-failed', 'crashed', 'ENGINE_ERROR')
    for (let i = 0; i < 9; i++) {
      recordRecentTerminal(session, `m-newer-${i}`, 'completed')
    }
    assert.equal(lookupRecentTerminalEntry(session, 'm-old-completed'), undefined)
    assert.equal(lookupRecentTerminalEntry(session, 'm-old-failed'), undefined)

    for (const evictedId of ['m-old-completed', 'm-old-failed']) {
      const { host, ws, sent } = makeResumeHost(session)
      await autoResumeFromHello.call(
        host,
        [
          {
            peerId: 'peer_evicted',
            agentId: 'main',
            inFlight: true,
            lastFrameSeq: 0,
            inFlightClientMessageId: evictedId,
          },
        ],
        ws,
      )
      const finalFrame = sent.find((f) => f.type === 'outbound.message' && f.isFinal === true)
      assert.ok(finalFrame, evictedId)
      assert.deepEqual(
        finalFrame.meta,
        {
          reconcile: 'interrupted',
          clientMessageId: evictedId,
        },
        `${evictedId} must NOT assert service_restart after ring eviction`,
      )
    }
  })
})
