import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import { describe, test } from 'node:test'
import type { OpenClaudeConfig } from '@openclaude/storage'
import {
  REMOTE_DRIVER_BACKEND,
  type RemoteDriverExecutionBackend,
  type RemoteReceiptV4,
  type RemoteSecurityEvent,
} from '@openclaude/protocol'
import { AntigravityAdapter } from '../engine/antigravityAdapter.js'
import { CodexAdapter } from '../engine/codexAdapter.js'
import type { CodexAppServerRunner } from '../engine/codexAppServerRunner.js'
import type { TurnParams } from '../engine/engineAdapter.js'
import type { EngineEvent, SessionStreamEvent } from '../engine/engineEvents.js'
import { GrokAdapter } from '../engine/grokAdapter.js'
import {
  ModelProgressEmitter,
  isUnifiedModelProgressEnabled,
  type ModelProgressPhase,
} from '../engine/modelProgressEmitter.js'
import { ZcodeAdapter } from '../engine/zcodeAdapter.js'
import { ZERO_RAW_USAGE } from '../remotePool/remoteAdapterHelpers.js'
import { RemoteEngineAdapter } from '../remotePool/remoteEngineAdapter.js'
import { resolveRemoteDriverCapabilities } from '../remotePool/driverContract.js'
import { createTurnEventHandlers } from '../session/turnEvents.js'

const MIN_CONFIG = {
  gateway: { port: 18789 },
  agents: [],
} as unknown as OpenClaudeConfig

function makeTurnParams(onEvent: (e: EngineEvent) => void): TurnParams {
  return {
    input: 'hello',
    toolUseIdToName: new Map(),
    onEvent,
    sessionTotals: {
      totalCostUSD: 0,
      turns: 0,
    },
    requestId: 'a'.repeat(32),
    turnKey: 'b'.repeat(64),
  }
}

describe('OCV5-1146 P0-2c: ModelProgressEmitter state machine & flood gating', () => {
  test('strictly edge-triggers call_start / thinking_start / thinking_stop with zero delta storm', () => {
    const emitted: ModelProgressPhase[] = []
    let now = 1_000
    const emitter = new ModelProgressEmitter((p) => emitted.push(p), { nowMs: () => now })

    for (let i = 0; i < 500; i++) {
      now += 1
      emitter.markThinkingStart()
    }
    assert.deepEqual(emitted, ['call_start', 'thinking_start'])
    assert.equal(emitter.isCallStarted, true)
    assert.equal(emitter.isInThinking, true)

    for (let i = 0; i < 500; i++) {
      now += 1
      emitter.markContentOrTool()
    }
    assert.deepEqual(emitted, ['call_start', 'thinking_start', 'thinking_stop'])
    assert.equal(emitter.isInThinking, false)

    // Second thinking phase in same turn does NOT re-emit call_start, only edge transitions
    emitter.markThinkingStart()
    emitter.markThinkingStart()
    emitter.finalize()
    emitter.markThinkingStart()
    emitter.markContentOrTool()
    emitter.markThinkingStop()
    assert.deepEqual(emitted, [
      'call_start',
      'thinking_start',
      'thinking_stop',
      'thinking_start',
      'thinking_stop',
    ])
    assert.equal(emitter.isFinalized, true)
  })

  test('direct text/tool without thinking emits only call_start once', () => {
    const emitted: ModelProgressPhase[] = []
    const emitter = new ModelProgressEmitter((p) => emitted.push(p))
    emitter.markContentOrTool()
    emitter.markContentOrTool()
    emitter.finalize()
    assert.deepEqual(emitted, ['call_start'])
  })

  test('OC_GATEWAY_UNIFIED_MODEL_PROGRESS=0 rollback switch disables all emissions', () => {
    const emitted: ModelProgressPhase[] = []
    const env: NodeJS.ProcessEnv = { OC_GATEWAY_UNIFIED_MODEL_PROGRESS: '0' }
    assert.equal(isUnifiedModelProgressEnabled(env), false)
    const emitter = new ModelProgressEmitter((p) => emitted.push(p), { env })
    emitter.markThinkingStart()
    emitter.markContentOrTool()
    emitter.finalize()
    assert.deepEqual(emitted, [])
  })

  test('session/turnEvents handleModelProgress clears startupPhaseActive and toggles thinking keepalive', () => {
    const emitted: SessionStreamEvent[] = []
    const state = {
      detached: false,
      startupPhaseActive: false,
      thinkingKeepalive: null as ReturnType<typeof setInterval> | null,
      idleTimer: null,
      terminalEngineBilling: null,
      terminalExternalBilling: null,
      turn: null,
    } as unknown as Parameters<typeof createTurnEventHandlers>[0]
    const handlers = createTurnEventHandlers(
      state,
      { onEvent: (e: SessionStreamEvent) => emitted.push(e) } as unknown as Parameters<typeof createTurnEventHandlers>[1],
      {} as unknown as Parameters<typeof createTurnEventHandlers>[2],
    )
    handlers.emitStartupPhase('engine_starting')
    assert.equal(state.startupPhaseActive, true)
    handlers.handleModelProgress('call_start')
    assert.equal(state.startupPhaseActive, false)
    handlers.handleModelProgress('thinking_start')
    assert.ok(state.thinkingKeepalive !== null)
    handlers.handleModelProgress('thinking_stop')
    assert.equal(state.thinkingKeepalive, null)
    assert.ok(
      emitted.some((e) => e.kind === 'turn_status' && e.status === null),
      'call_start/thinking_stop must clear startup & thinking turn_status',
    )
  })
})

describe('OCV5-1146 P0-2c: non-CCB engine adapters emit unified model_progress', () => {
  test('CodexAdapter emits edge-triggered model_progress on thinking -> text -> result across turns', async () => {
    class FakeCodexKernel extends EventEmitter {
      model = 'gpt-5.4'
      effortLevel = 'medium'
      isRunning = true
      async start() {}
      async preheat() {}
      setConsultTurn() {}
      submit = async () => {}
      interrupt = () => true
      shutdown = async () => {}
      waitForOutputDrain = async () => {}
      clearSessionId() {}
      setResumeSessionId() {}
      setModel() {}
      setEffortLevel() {}
      setServiceTier() { return 'unchanged' as const }
      needsRestartForConfigChange() { return false }
    }
    const kernel = new FakeCodexKernel()
    const adapter = new CodexAdapter(
      {
        sessionKey: 'agent:main:webchat:dm:codex-mp',
        agentId: 'main',
        agentBaseDir: '/tmp',
        config: MIN_CONFIG,
      },
      kernel as unknown as CodexAppServerRunner,
    )
    const phases: ModelProgressPhase[] = []
    adapter.on('model_progress', (p: ModelProgressPhase) => phases.push(p))

    const run1 = adapter.submitTurn(makeTurnParams(() => {}))
    for (let i = 0; i < 5; i++) {
      kernel.emit('message', {
        type: 'stream_event',
        session_id: 'thr-1',
        event: { type: 'content_block_delta', index: 0, delta: { type: 'thinking_delta', thinking: `t${i}` } },
      })
    }
    for (let i = 0; i < 5; i++) {
      kernel.emit('message', {
        type: 'stream_event',
        session_id: 'thr-1',
        event: { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: `a${i}` } },
      })
    }
    kernel.emit('message', { type: 'result', subtype: 'success', is_error: false, requestId: 'a'.repeat(32) })
    await run1.summary
    assert.deepEqual(phases, ['call_start', 'thinking_start', 'thinking_stop'])

    // Turn 2 gets a fresh per-turn ModelProgressEmitter
    phases.length = 0
    const run2 = adapter.submitTurn(makeTurnParams(() => {}))
    kernel.emit('model_progress', 'thinking_start')
    kernel.emit('model_progress', 'thinking_stop')
    kernel.emit('message', { type: 'result', subtype: 'success', is_error: false, requestId: 'a'.repeat(32) })
    await run2.summary
    assert.deepEqual(phases, ['call_start', 'thinking_start', 'thinking_stop'])
  })

  test('AntigravityAdapter emits per-turn model_progress (isolated across turns in persistent mode)', () => {
    const adapter = new AntigravityAdapter({
      sessionKey: 'agent:main:webchat:dm:agy-mp',
      agentId: 'main',
      agentBaseDir: '/tmp',
      config: MIN_CONFIG,
    })
    const phases: ModelProgressPhase[] = []
    adapter.on('model_progress', (p: ModelProgressPhase) => phases.push(p))

    const priv = adapter as unknown as {
      active: unknown
      createTurnContext: (p: TurnParams, r: () => void) => { sawOutput: boolean; params: TurnParams }
    }

    // Turn 1
    const ctx1 = priv.createTurnContext(makeTurnParams(() => {}), () => {})
    priv.active = ctx1
    ctx1.params.onEvent({ kind: 'block', block: { kind: 'thinking', text: 'plan 1' } })
    ctx1.params.onEvent({ kind: 'block', block: { kind: 'thinking', text: 'plan 2' } })
    ctx1.sawOutput = true
    ctx1.params.onEvent({ kind: 'block', block: { kind: 'text', text: 'answer' } })
    ctx1.params.onEvent({ kind: 'final', meta: {} })
    assert.deepEqual(phases, ['call_start', 'thinking_start', 'thinking_stop'])

    // Turn 2 (simulating persistent process reuse) MUST emit fresh call_start + thinking edges
    phases.length = 0
    const ctx2 = priv.createTurnContext(makeTurnParams(() => {}), () => {})
    priv.active = ctx2
    ctx2.params.onEvent({ kind: 'block', block: { kind: 'thinking', text: 'turn2 thought' } })
    ctx2.params.onEvent({ kind: 'final', meta: {} })
    assert.deepEqual(phases, ['call_start', 'thinking_start', 'thinking_stop'])
  })

  test('GrokAdapter emits edge-triggered model_progress from thought -> text -> tool_call -> end', () => {
    const adapter = new GrokAdapter({
      sessionKey: 'agent:main:webchat:dm:grok-mp',
      agentId: 'main',
      agentBaseDir: '/tmp',
      config: MIN_CONFIG,
    })
    const phases: ModelProgressPhase[] = []
    adapter.on('model_progress', (p: ModelProgressPhase) => phases.push(p))

    const ctx = {
      timing: { once() {} },
      params: makeTurnParams(() => {}),
      assistantText: '',
      thinkingText: '',
      assistantSegments: [],
      thinkingSegments: [],
      lastContentKind: null,
      tools: new Map(),
      toolStartedAt: new Map(),
      finalizedToolIds: new Set(),
      pendingToolIds: new Set(),
      terminal: false,
      abandoned: false,
      interrupted: false,
      creditExhausted: false,
      errorDetail: null,
      lastUsage: { inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0, reasoningTokens: 0, totalTokens: 0 },
      resolveSummary: () => {},
      sawEnd: false,
      droppedNativeResume: false,
      elidedPlatformContext: false,
      promptInputsKey: null,
      modelProgress: new ModelProgressEmitter((p) => adapter.emit('model_progress', p)),
    }
    const priv = adapter as unknown as {
      active: unknown
      handleLine: (c: unknown, line: string) => void
    }
    priv.active = ctx
    priv.handleLine(ctx, JSON.stringify({ type: 'thought', data: 'reasoning 1' }))
    priv.handleLine(ctx, JSON.stringify({ type: 'thought', data: 'reasoning 2' }))
    priv.handleLine(ctx, JSON.stringify({ type: 'text', data: 'hello' }))
    priv.handleLine(ctx, JSON.stringify({ type: 'text', data: ' world' }))
    priv.handleLine(ctx, JSON.stringify({ type: 'end', stopReason: 'end_turn' }))
    assert.deepEqual(phases, ['call_start', 'thinking_start', 'thinking_stop'])
  })

  test('ZcodeAdapter emits edge-triggered model_progress from reasoning -> text -> finalize', () => {
    const adapter = new ZcodeAdapter({
      sessionKey: 'agent:main:webchat:dm:zcode-mp',
      agentId: 'main',
      agentBaseDir: '/tmp',
      config: MIN_CONFIG,
    })
    const phases: ModelProgressPhase[] = []
    adapter.on('model_progress', (p: ModelProgressPhase) => phases.push(p))

    const ctx = {
      params: makeTurnParams(() => {}),
      startedAt: Date.now(),
      assistantText: '',
      thinkingText: '',
      assistantSegments: [],
      thinkingSegments: [],
      tools: new Map(),
      terminal: false,
      abandoned: false,
      interrupted: false,
      errorDetail: null,
      resolveSummary: () => {},
      creditGuard: { isExhausted: false },
      relayUsage: null,
      lastUsage: { inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0, reasoningTokens: 0, totalTokens: 0 },
      modelProgress: new ModelProgressEmitter((p) => adapter.emit('model_progress', p)),
    }
    const priv = adapter as unknown as {
      active: unknown
      emitContentDelta: (c: unknown, part: { id: string; kind: 'reasoning' | 'text'; text: string; ts: number; truncated: boolean }, delta: string, idx: number) => void
      finalize: (c: unknown, isError: boolean) => void
    }
    priv.active = ctx
    priv.emitContentDelta(ctx, { id: 'p1', kind: 'reasoning', text: 'r1', ts: 1, truncated: false }, 'r1', 0)
    priv.emitContentDelta(ctx, { id: 'p1', kind: 'reasoning', text: 'r1r2', ts: 2, truncated: false }, 'r2', 0)
    priv.emitContentDelta(ctx, { id: 'p2', kind: 'text', text: 'ans', ts: 3, truncated: false }, 'ans', 0)
    priv.finalize(ctx, false)
    assert.deepEqual(phases, ['call_start', 'thinking_start', 'thinking_stop'])
  })

  test('RemoteEngineAdapter emits edge-triggered model_progress on remote thinking -> text -> receipt', async () => {
    const executionBackend: RemoteDriverExecutionBackend = {
      kind: REMOTE_DRIVER_BACKEND,
      version: 4,
      engineId: 'codex',
      authorityEngine: 'codex',
      driverId: 'codex-v4',
      driverVersion: '4.0.0',
      generation: '1',
      profileId: 'prof-1',
      authEpoch: 'epoch-1',
      sessionKey: 'agent:main:webchat:dm:remotemp01',
      operationId: '55555555-5555-4555-8555-555555555555',
    }
    const fakeLane = {
      binding: { canonicalModel: 'gpt-5.4' },
      validateTurnSubmission: () => ({ input: 'hi' }),
      resolveClientToolName: (name: string) => name,
      interrupt: () => true,
      stopLane: async () => {},
      executeTurn: async (
        _req: unknown,
        cbs: {
          onSubmitted: () => void
          onSecurityEvent: (ev: RemoteSecurityEvent) => void
        },
      ) => {
        cbs.onSubmitted()
        cbs.onSecurityEvent({
          seq: 1,
          tsMs: 1,
          payload: { kind: 'textDelta', channel: 'thinking', delta: 'step 1' },
        } as unknown as RemoteSecurityEvent)
        cbs.onSecurityEvent({
          seq: 2,
          tsMs: 2,
          payload: { kind: 'textDelta', channel: 'thinking', delta: 'step 2' },
        } as unknown as RemoteSecurityEvent)
        cbs.onSecurityEvent({
          seq: 3,
          tsMs: 3,
          payload: { kind: 'textDelta', channel: 'assistant', delta: 'done' },
        } as unknown as RemoteSecurityEvent)
        const receipt = {
          receiptVersion: 4,
          status: 'success',
          nativeStatus: 'completed',
          usageMode: 'cumulative',
          countersFinal: {
            input_tokens: 10,
            output_tokens: 5,
            cache_read_input_tokens: 0,
            cache_creation_input_tokens: 0,
            reasoning_output_tokens: 2,
          },
          usage: {
            inputTokens: 10,
            outputTokens: 5,
            cacheReadTokens: 0,
            cacheWriteTokens: 0,
            reasoningTokens: 2,
            costUsd: 0,
          },
        } as unknown as RemoteReceiptV4
        return { kind: 'completed' as const, receipt }
      },
    }
    const adapter = Object.create(RemoteEngineAdapter.prototype) as RemoteEngineAdapter
    EventEmitter.call(adapter)
    Object.assign(adapter, {
      executionBackend,
      engineId: executionBackend.authorityEngine,
      capabilities: resolveRemoteDriverCapabilities('codex', false),
      lane: fakeLane,
      _agentId: 'main',
      _engineSessionId: 'agent:main:webchat:dm:remotemp01',
      _nativeId: null,
      _spawnEmitted: false,
      _model: 'gpt-5.4',
      _effortLevel: undefined,
      _toolsets: undefined,
      _executionTarget: { kind: 'local' },
      _shuttingDown: false,
      _threadCumulativeBaseline: { ...ZERO_RAW_USAGE },
      lastActivityAt: Date.now(),
    })
    const phases: ModelProgressPhase[] = []
    adapter.on('model_progress', (p: ModelProgressPhase) => phases.push(p))

    const run = adapter.submitTurn({
      ...makeTurnParams(() => {}),
      modelAuthority: {
        executionDescriptor: { executionBackend },
      } as TurnParams['modelAuthority'],
    })
    await run.summary
    assert.deepEqual(phases, ['call_start', 'thinking_start', 'thinking_stop'])
  })

  test('RemoteEngineAdapter forwards presentation thinking_delta, emits call_start on submit, and deduplicates paired security reasoning deltas', async () => {
    const executionBackend: RemoteDriverExecutionBackend = {
      kind: REMOTE_DRIVER_BACKEND,
      version: 4,
      engineId: 'antigravity',
      authorityEngine: 'antigravity',
      driverId: 'antigravity-v4',
      driverVersion: '4.0.0',
      generation: '1',
      profileId: 'prof-1',
      authEpoch: 'epoch-1',
      sessionKey: 'agent:main:webchat:dm:remotemp02',
      operationId: '66666666-6666-4666-8666-666666666666',
    }
    let laneWarm = false
    const phases: ModelProgressPhase[] = []
    let phasesAfterSubmit: ModelProgressPhase[] = []
    const emittedBlocks: Array<{ kind: string; text?: string; messageId?: string }> = []
    let partialThinkingDuringTurn = ''

    const fakeLane = {
      binding: { canonicalModel: 'antigravity-gemini-4-neon-remote' },
      stopped: false,
      get hasWarmRemoteSession() {
        return laneWarm
      },
      validateTurnSubmission: () => ({ input: 'hi' }),
      resolveClientToolName: (name: string) => name,
      interrupt: () => true,
      stopLane: async () => {},
      recycleForConfigChange: async () => {
        laneWarm = false
      },
      executeTurn: async (
        _req: unknown,
        cbs: {
          onNativeSession: (id: string) => void
          onSubmitted: () => void
          onPresentationItem: (item: { kind: string; text?: string }) => void
          onSecurityEvent: (ev: RemoteSecurityEvent) => void
        },
      ) => {
        laneWarm = true
        cbs.onNativeSession('conv-agy-1')
        cbs.onSubmitted()
        phasesAfterSubmit = [...phases]
        // Antigravity path: thinking_delta only via presentation
        cbs.onPresentationItem({ kind: 'thinking_delta', text: 'Analyze ' })
        cbs.onPresentationItem({ kind: 'thinking_delta', text: '\n' })
        // CC/Codex paired path: presentation thinking_delta immediately followed by security textDelta(reasoning)
        cbs.onPresentationItem({ kind: 'thinking_delta', text: '\n' })
        cbs.onSecurityEvent({
          seq: 1,
          tsMs: 1,
          payload: { kind: 'textDelta', channel: 'reasoning', delta: '\n' },
        } as unknown as RemoteSecurityEvent)
        cbs.onPresentationItem({ kind: 'thinking_delta', text: 'paired step.' })
        cbs.onSecurityEvent({
          seq: 2,
          tsMs: 2,
          payload: { kind: 'textDelta', channel: 'reasoning', delta: 'paired step.' },
        } as unknown as RemoteSecurityEvent)
        partialThinkingDuringTurn = adapter.getPartialSnapshot().thinkingText
        cbs.onSecurityEvent({
          seq: 3,
          tsMs: 3,
          payload: { kind: 'textDelta', channel: 'answer', delta: 'Final answer.' },
        } as unknown as RemoteSecurityEvent)
        const receipt = {
          receiptVersion: 4,
          status: 'success',
          nativeStatus: 'completed',
          usageMode: 'cumulative',
          countersFinal: {
            input_tokens: 10,
            output_tokens: 5,
            cache_read_input_tokens: 0,
            cache_creation_input_tokens: 0,
            reasoning_output_tokens: 4,
          },
          usage: {
            inputTokens: 10,
            outputTokens: 5,
            cacheReadTokens: 0,
            cacheWriteTokens: 0,
            reasoningTokens: 4,
            costUsd: 0,
          },
        } as unknown as RemoteReceiptV4
        return { kind: 'settled' as const, receipt, outcome: 'completed', nativeSessionId: 'conv-agy-1' }
      },
    }
    const adapter = Object.create(RemoteEngineAdapter.prototype) as RemoteEngineAdapter
    EventEmitter.call(adapter)
    Object.assign(adapter, {
      executionBackend,
      engineId: executionBackend.authorityEngine,
      capabilities: resolveRemoteDriverCapabilities('antigravity', false),
      lane: fakeLane,
      _agentId: 'main',
      _engineSessionId: 'agent:main:webchat:dm:remotemp02',
      _nativeId: null,
      _spawnEmitted: false,
      _model: 'antigravity-gemini-4-neon-remote',
      _effortLevel: undefined,
      _toolsets: undefined,
      _executionTarget: { kind: 'local' },
      _shuttingDown: false,
      _threadCumulativeBaseline: { ...ZERO_RAW_USAGE },
      lastActivityAt: Date.now(),
    })
    adapter.on('model_progress', (p: ModelProgressPhase) => phases.push(p))

    assert.equal(adapter.hasWarmProcess, false, 'cold adapter must not claim hasWarmProcess')
    const run = adapter.submitTurn({
      ...makeTurnParams((ev) => {
        if (ev.kind === 'block') {
          emittedBlocks.push({
            kind: ev.block.kind,
            ...('text' in ev.block ? { text: ev.block.text } : {}),
            ...('messageId' in ev.block && ev.block.messageId ? { messageId: ev.block.messageId } : {}),
          })
        }
      }),
      thinkingMessageId: 'think-msg-1',
      assistantMessageId: 'asst-msg-1',
      modelAuthority: {
        executionDescriptor: { executionBackend },
      } as TurnParams['modelAuthority'],
    })
    const summary = await run.summary
    assert.deepEqual(phasesAfterSubmit, ['call_start'], 'onSubmitted must clear startup phase immediately via call_start')
    assert.deepEqual(phases, ['call_start', 'thinking_start', 'thinking_stop'])
    const thinkingBlocks = emittedBlocks.filter((b) => b.kind === 'thinking')
    assert.equal(
      thinkingBlocks.map((b) => b.text).join(''),
      'Analyze \n\npaired step.',
      'presentation thinking_delta must be emitted without duplicating paired security reasoning deltas',
    )
    assert.equal(thinkingBlocks[0]?.messageId, 'think-msg-1-s0')
    assert.equal(partialThinkingDuringTurn, 'Analyze \n\npaired step.')
    assert.equal(summary?.thinkingText, 'Analyze \n\npaired step.')
    assert.equal(summary?.assistantText, 'Final answer.')

    // Between turns: isRunning is false, but hasWarmProcess is true so Turn 2+ skips false engine_starting
    assert.equal(adapter.isRunning, false)
    assert.equal(adapter.hasWarmProcess, true)

    await adapter.restartForConfigChange()
    assert.equal(adapter.hasWarmProcess, false, 'recycle must clear hasWarmProcess')
  })
})
