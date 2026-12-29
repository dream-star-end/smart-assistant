import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import { describe, it } from 'node:test'
import type { WebSocket } from 'ws'
import type { EngineEvent } from '../engine/engineEvents.js'
import {
  finishAntigravityTurn,
  handleAntigravityLine,
  reconcilePendingAntigravityTools,
  type AntigravityStreamHost,
} from '../engine/antigravity/streamProtocol.js'
import {
  abandonAntigravityTurn,
  forceEndAntigravityTurn,
  type AntigravityLifecycleHost,
} from '../engine/antigravity/turnLifecycle.js'
import type { TurnContext } from '../engine/antigravity/types.js'
import {
  emitResult as codexEmitResult,
  emitToolResult as codexEmitToolResult,
  type CodexNotificationHost,
} from '../engine/codexAppServerNotifications.js'
import { resetAttemptState as codexResetAttemptState, type CodexTurnExecutionHost } from '../engine/codexTurnExecution.js'
import { _doShutdown as gatewayDoShutdown, type GatewayLifecycleHost } from '../gatewayLifecycle.js'
import { nativeTaskStep } from '../engine/antigravity/nativeTasks.js'
import { _promptQueueContext, _registerPromptQueueClient, type PromptQueueDispatchHost } from '../promptQueueDispatch.js'
import { handleWsHelloFrame } from '../wsHandshake.js'

function makeAntigravityCtx(events: EngineEvent[]): { ctx: TurnContext; summary: Promise<unknown> } {
  let resolveSummary!: (v: unknown) => void
  const summary = new Promise((r) => { resolveSummary = r })
  const ctx = {
    params: {
      traceId: 'trace-1729',
      toolUseIdToName: new Map(),
      sessionTotals: { turns: 0, totalCostUSD: 0 },
      onEvent: (ev: EngineEvent) => events.push(ev),
    },
    conversationId: 'conv-1',
    requestedConversationId: 'conv-1',
    resumedLaunch: false,
    firstOwnStepIndex: 0,
    maxObservedStepIndex: 0,
    sawOutput: false,
    trailingErrorStep: false,
    trailingErrorDetail: null,
    ownErrorStep: false,
    preludeErrorDetail: null,
    tools: new Map(),
    toolStartedAt: new Map(),
    pendingToolIds: new Set<string>(),
    boundedFileToolStartedAt: new Map(),
    usageSteps: new Set(),
    usage: { inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheCreationTokens: 0, thinkingTokens: 0 },
    workerUsageDelta: { inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, thinkingTokens: 0 },
    lastPrompt: null,
    assistantText: '',
    thinkingText: '',
    assistantSegments: [],
    thinkingSegments: [],
    lastWasText: false,
    lastWasThinking: false,
    terminal: false,
    abandoned: false,
    interrupted: false,
    interruptReason: null,
    errorDetail: null,
    deliveredSuccess: false,
    startedAt: Date.now(),
    inputBytes: 0,
    stdoutEvents: 0,
    stepEvents: 0,
    resultResponseBytes: 0,
    nativeRecovery: false,
    elidedPlatformContext: false,
    exitCode: 0,
    proc: null,
    procClosed: true,
    keepalive: null,
    resultTimer: null,
    thinkingWatcher: null,
    swarmWatcher: null,
    swarmCommitted: false,
    lastEmittedSwarmSnapshot: null,
    resolveSummary,
  } as unknown as TurnContext
  return { ctx, summary }
}

describe('OCV5-1729: Antigravity dangling tool_use reconciliation', () => {
  it('completes tool steps on CANCELED / SKIPPED states and reconciles remaining pending tools on finish/forceEnd/abandon', async () => {
    // 1. CANCELED & SKIPPED steps close immediately via handleAntigravityLine
    {
      const events: EngineEvent[] = []
      const { ctx } = makeAntigravityCtx(events)
      const streamHost = {
        sessionKey: 'sess-agy-1',
        emitAdapterEvent: () => {},
        stopKeepalive: () => {},
        commitTerminalSwarmBoard: () => {},
      } as unknown as AntigravityStreamHost

      handleAntigravityLine(ctx, JSON.stringify({
        event: 'step_update',
        step_update: {
          conversation_id: 'conv-1',
          step_index: 1,
          step_type: 'tool',
          state: 'ACTIVE',
          tool_info: { name: 'read_file', parameters: { Path: '/a.ts' } },
        },
      }), streamHost)
      assert.equal(ctx.pendingToolIds.size, 1)

      handleAntigravityLine(ctx, JSON.stringify({
        event: 'step_update',
        step_update: {
          conversation_id: 'conv-1',
          step_index: 1,
          step_type: 'tool',
          state: 'CANCELED',
          tool_info: { name: 'read_file', parameters: { Path: '/a.ts' } },
        },
      }), streamHost)
      assert.equal(ctx.pendingToolIds.size, 0)
      assert.equal([...ctx.tools.values()][0]?.completed, true)
      assert.equal([...ctx.tools.values()][0]?.isError, false)
    }

    // 2. Active tool left open at finishAntigravityTurn reconciles neutrally before final event
    {
      const events: EngineEvent[] = []
      const { ctx, summary } = makeAntigravityCtx(events)
      const streamHost = {
        sessionKey: 'sess-agy-2',
        emitAdapterEvent: () => {},
        stopKeepalive: () => {},
        commitTerminalSwarmBoard: () => {},
      } as unknown as AntigravityStreamHost

      handleAntigravityLine(ctx, JSON.stringify({
        event: 'step_update',
        step_update: {
          conversation_id: 'conv-1',
          step_index: 2,
          step_type: 'tool',
          state: 'ACTIVE',
          tool_info: { name: 'run_command', parameters: { CommandLine: 'npm test' } },
        },
      }), streamHost)
      assert.equal(ctx.pendingToolIds.size, 1)

      finishAntigravityTurn(ctx, 1, streamHost)
      const res = (await summary) as { tools: Array<{ completed: boolean; isError: boolean }> }
      assert.equal(ctx.pendingToolIds.size, 0)
      assert.equal(res.tools[0]?.completed, true)
      assert.equal(res.tools[0]?.isError, false)
      const resultIdx = events.findIndex((e) => e.kind === 'block' && e.block.kind === 'tool_result')
      const finalIdx = events.findIndex((e) => e.kind === 'final')
      assert.ok(resultIdx >= 0 && finalIdx > resultIdx)
    }

    // 3. forceEndAntigravityTurn and abandonAntigravityTurn also zero pendingToolIds
    {
      const events: EngineEvent[] = []
      const { ctx } = makeAntigravityCtx(events)
      ctx.tools.set('t-force', {
        toolUseId: 't-force', blockId: 't-force', toolName: 'Bash', inputJson: {}, inputPreview: '',
        output: '', completed: false, isError: false, durationMs: 0, ts: Date.now(), arrivedAt: Date.now(),
      })
      ctx.pendingToolIds.add('t-force')
      const lifecycleHost = {
        sessionKey: 'sess-agy-3',
        delegates: { has: () => false },
        getTimingHooks: () => undefined,
        clearActiveIf: () => {},
      } as unknown as AntigravityLifecycleHost
      forceEndAntigravityTurn(ctx, lifecycleHost)
      assert.equal(ctx.pendingToolIds.size, 0)
      assert.equal(ctx.tools.get('t-force')?.completed, true)

      // Idempotent helper check + abandon path
      reconcilePendingAntigravityTools(ctx, true)
      assert.equal(ctx.pendingToolIds.size, 0)

      const events2: EngineEvent[] = []
      const { ctx: ctx2 } = makeAntigravityCtx(events2)
      ctx2.tools.set('t-ab', {
        toolUseId: 't-ab', blockId: 't-ab', toolName: 'Read', inputJson: {}, inputPreview: '',
        output: '', completed: false, isError: false, durationMs: 0, ts: Date.now(), arrivedAt: Date.now(),
      })
      ctx2.pendingToolIds.add('t-ab')
      abandonAntigravityTurn(ctx2, null, 'aborted', {
        ...lifecycleHost,
        stopKeepalive: () => {},
        commitTerminalSwarmBoard: () => {},
        emitAdapterEvent: () => {},
      } as unknown as AntigravityLifecycleHost)
      assert.equal(ctx2.pendingToolIds.size, 0)
      assert.equal(ctx2.tools.get('t-ab')?.completed, true)
    }
  })
})

describe('OCV5-1729: Codex dangling tool_use reconciliation', () => {
  it('emits closing tool_result for unmatched emittedToolUseIds on emitResult and resetAttemptState without duplicating settled tools', () => {
    const messages: unknown[] = []
    const host = {
      threadId: 'thread-1',
      opts: { sessionKey: 'sess-codex', model: 'gpt-6.3-astra' },
      emittedToolUseIds: new Set(['tu-done', 'tu-dangling']),
      emittedToolResultIds: new Set(['tu-done']),
      attemptHadToolOrPermission: false,
      attemptEmittedTerminal: false,
      hasCurrentStructuredOutput: false,
      currentStructuredOutput: undefined,
      pendingUserInputs: new Map(),
      activeTurnTotal: null,
      priorTurnTotal: null,
      reasoningItemState: new Map(),
      inflightItemHandlers: new Set(),
      collabReceiverToSpawnId: new Map(),
      collabSpawnReceivers: new Map(),
      completedCollabSpawnResults: new Map(),
      emit(_event: string, payload: unknown) {
        messages.push(payload)
      },
      emitAssistantToolUse() {},
      resetCallUsageAttribution() {},
      settleAllPendingUserInputs() {},
      emitToolResult(
        toolUseId: string,
        content: string,
        isError: boolean,
        orphanPairing?: { name: string; input: unknown },
      ) {
        codexEmitToolResult.call(
          this as unknown as CodexNotificationHost,
          toolUseId,
          content,
          isError,
          orphanPairing,
        )
      },
    }

    codexEmitResult.call(host as unknown as CodexNotificationHost, {
      durationMs: 100,
      ok: false,
      error: 'interrupted',
    })

    // First message is closing tool_result for tu-dangling, second is terminal result
    assert.equal(messages.length, 2)
    assert.deepEqual((messages[0] as { message: { content: unknown[] } }).message.content, [
      { type: 'tool_result', tool_use_id: 'tu-dangling', content: '', is_error: false },
    ])
    assert.equal((messages[1] as { type: string }).type, 'result')

    // Calling resetAttemptState afterwards must not duplicate tu-dangling, and must clear both sets
    host.emittedToolUseIds.add('tu-reset-only')
    codexResetAttemptState.call(host as unknown as CodexTurnExecutionHost)
    assert.equal(messages.length, 3)
    assert.deepEqual((messages[2] as { message: { content: unknown[] } }).message.content, [
      { type: 'tool_result', tool_use_id: 'tu-reset-only', content: '', is_error: false },
    ])
    assert.equal(host.emittedToolUseIds.size, 0)
    assert.equal(host.emittedToolResultIds.size, 0)

    // Calling emitResult with nativeDelegation must finish nativeDelegation FIRST, never emit duplicate
    // tool_result or synthesize codex:unknown even if emitResult runs again after settlement
    let nativeFinished = false
    const nativeMessages: unknown[] = []
    const nativeHost = {
      ...host,
      emittedToolUseIds: new Set(['agent-group-1']),
      emittedToolResultIds: new Set<string>(),
      nativeDelegation: {
        finish(h: CodexNotificationHost) {
          if (nativeFinished) return
          nativeFinished = true
          h.emitToolResult('agent-group-1', '子任务结果待确认', false)
        },
      },
      emit(_event: string, payload: unknown) {
        nativeMessages.push(payload)
      },
      emitAssistantToolUse(id: string, name: string) {
        nativeMessages.push({ type: 'synthetic_tool_use', id, name })
      },
    }
    codexEmitResult.call(nativeHost as unknown as CodexNotificationHost, {
      durationMs: 50,
      ok: false,
      error: 'proc closed',
    })
    // Exactly 1 tool_result ('子任务结果待确认') + 1 terminal result; ZERO codex:unknown
    assert.equal(nativeMessages.length, 2)
    assert.deepEqual((nativeMessages[0] as { message: { content: unknown[] } }).message.content, [
      { type: 'tool_result', tool_use_id: 'agent-group-1', content: '子任务结果待确认', is_error: false },
    ])
    assert.equal(nativeHost.emittedToolUseIds.size, 0)
    assert.equal(nativeHost.emittedToolResultIds.size, 0)
  })
})

describe('OCV5-1729: Antigravity nativeTaskStep CANCELED / SKIPPED copy', () => {
  it('outputs canceled/skipped copy rather than launched copy when native task is CANCELED or SKIPPED without error', () => {
    const prevEnv = process.env.OC_SELFHOST_ENGINE_LOCAL_TURNS
    process.env.OC_SELFHOST_ENGINE_LOCAL_TURNS = '1'
    try {
      for (const [state, expectedOutput] of [
        ['CANCELED', '原生委派已取消'],
        ['SKIPPED', '原生委派已跳过'],
      ] as const) {
        const events: EngineEvent[] = []
        const { ctx } = makeAntigravityCtx(events)
        assert.equal(
          nativeTaskStep(ctx, `nt-${state}`, { tool_info: { name: 'invoke_subagent' } }, 'invoke_subagent', 'ACTIVE'),
          true,
        )
        assert.equal(
          nativeTaskStep(ctx, `nt-${state}`, { tool_info: { name: 'invoke_subagent' } }, 'invoke_subagent', state),
          true,
        )
        const tool = ctx.tools.get(`nt-${state}`)
        assert.equal(tool?.completed, true)
        assert.equal(tool?.isError, false)
        assert.equal(tool?.output, expectedOutput)
      }
    } finally {
      if (prevEnv === undefined) Reflect.deleteProperty(process.env, 'OC_SELFHOST_ENGINE_LOCAL_TURNS')
      else process.env.OC_SELFHOST_ENGINE_LOCAL_TURNS = prevEnv
    }
  })
})

describe('OCV5-1729: PromptQueueDispatch single WS close listener', () => {
  it('registers at most 1 close listener per WebSocket across 20 sessions and cleans up all sessions and peers on close', () => {
    const ws = new EventEmitter() as unknown as WebSocket
    const disconnected: string[] = []
    const host: PromptQueueDispatchHost = {
      _bridgeConnections: new Set([ws]),
      _promptQueueClientSessions: new WeakMap(),
      _promptQueueCoordinator: {
        disconnect: async (ctx: { owner: { sessionKey: string } }) => {
          disconnected.push(ctx.owner.sessionKey)
        },
      } as unknown as PromptQueueDispatchHost['_promptQueueCoordinator'],
      _sendStampedSessionFrame: () => {},
      clientsByPeer: new Map(),
      log: { warn: () => {} } as unknown as PromptQueueDispatchHost['log'],
    }

    for (let i = 0; i < 20; i += 1) {
      const ctx = _promptQueueContext.call(host, 'u3', `peer-${i}`, 'main')
      _registerPromptQueueClient.call(host, ws, ctx, true)
    }

    assert.equal((ws as unknown as EventEmitter).listenerCount('close'), 1, 'must attach only 1 close listener per ws')
    assert.equal(host.clientsByPeer.size, 20)

    ;(ws as unknown as EventEmitter).emit('close')
    assert.equal(disconnected.length, 20, 'all 20 sessions disconnected on close')
    assert.equal(host.clientsByPeer.size, 0, 'all peer buckets cleaned up on close')
    assert.equal(host._promptQueueClientSessions.has(ws), false)
  })

  it('skips registration on already-closed WS and stops handleWsHello loop when WS closes mid-await', async () => {
    const closedWs = Object.assign(new EventEmitter(), { readyState: 3 }) as unknown as WebSocket
    const host: PromptQueueDispatchHost = {
      _bridgeConnections: new Set([closedWs]),
      _promptQueueClientSessions: new WeakMap(),
      _promptQueueCoordinator: { disconnect: async () => {} } as unknown as PromptQueueDispatchHost['_promptQueueCoordinator'],
      _sendStampedSessionFrame: () => {},
      clientsByPeer: new Map(),
      log: { warn: () => {} } as unknown as PromptQueueDispatchHost['log'],
    }
    _registerPromptQueueClient.call(host, closedWs, _promptQueueContext.call(host, 'u3', 'peer-closed', 'main'), true)
    assert.equal(host.clientsByPeer.size, 0)
    assert.equal((closedWs as unknown as EventEmitter).listenerCount('close'), 0)

    // handleWsHello stops registering remaining peers and skips coordinator.hello once ws closes mid-await
    const liveWs = Object.assign(new EventEmitter(), { readyState: 1 }) as unknown as WebSocket
    const registeredPeers: string[] = []
    const helloPeers: string[] = []
    const wsHost = {
      _bridgeConnections: new Set([liveWs]),
      _recentHelloPeers: new WeakMap(),
      _promptQueueCoordinator: {
        hello: async (ctx: { owner: { peer: { id: string } } }) => {
          helloPeers.push(ctx.owner.peer.id)
          // Simulate socket closing during the first peer's hello await
          ;(liveWs as unknown as { readyState: number }).readyState = 3
        },
      },
      autoResumeFromHello: async () => {},
      getWsUserId: () => 'u3',
      _promptQueueContext: (uid: string, peerId: string, agentId: string) =>
        _promptQueueContext.call(host, uid, peerId, agentId),
      _registerPromptQueueClient: (_ws: WebSocket, ctx: { owner: { peer: { id: string } } }) => {
        registeredPeers.push(ctx.owner.peer.id)
      },
      _flushPendingRepoBinds: () => {
        throw new Error('must not flush repo binds after ws closed')
      },
      log: { error: () => {}, warn: () => {} },
    } as unknown as Parameters<typeof handleWsHelloFrame>[0]

    await handleWsHelloFrame(
      wsHost,
      liveWs,
      {
        type: 'inbound.hello',
        peers: [
          { peerId: 'p1', agentId: 'main' },
          { peerId: 'p2', agentId: 'main' },
        ],
      },
      true,
    )
    assert.deepEqual(registeredPeers, ['p1'])
    assert.deepEqual(helloPeers, ['p1'])
  })
})

describe('OCV5-1729: GatewayLifecycle shutdown retries sessions.shutdownAll once', () => {
  it('retries sessions.shutdownAll when the first call rejects', async () => {
    let attempts = 0
    const warnings: string[] = []
    const stop = { stop() {} }
    const close = { async shutdown() {} }
    const host = {
      _shuttingDown: false,
      _shutdownPromise: null,
      _runtimeRecycleDrainCoordinator: {
        shutdown: () => {},
        retiredWithLocalVolumes: () => false,
      },
      _remoteSwarmRuntime: { shutdownAll: async () => {} },
      _containerPreview: close,
      liveBrowser: close,
      _runtimeConfigClient: stop,
      uploadMaintenance: stop,
      boardAutomation: stop,
      channels: new Map(),
      deps: {},
      async _persistAndCloseDelegateJobs() {},
      sessions: {
        beginPlannedShutdown: () => {},
        shutdownAll: async () => {
          attempts += 1
          if (attempts === 1) throw new Error('transient relay failure')
        },
        awaitResumeMapFlush: async () => {},
      },
      _promptQueueCoordinator: null,
      _toolFailureReporter: null,
      turnLifecycle: { release: async () => {} },
      httpServer: null,
      wss: null,
      log: {
        info: () => {},
        warn: (msg: string) => warnings.push(msg),
        error: () => {},
      },
    } as unknown as GatewayLifecycleHost

    await gatewayDoShutdown.call(host, false)
    assert.equal(attempts, 2, 'shutdownAll must be retried once after first failure')
    assert.ok(warnings.some((w) => w.includes('retrying remaining sessions once')))
  })
})
