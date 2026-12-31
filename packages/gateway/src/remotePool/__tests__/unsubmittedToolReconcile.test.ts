/**
 * Regression suite for OCV5-1716 (2026-12-28 OCV5-1711 incident):
 * Automatic reconciliation of observed-but-never-submitted (`toolCallObserved(started)` without
 * `onToolExecuting`) ghost tool calls in `remoteAdapterHelpers` and `RemoteEngineAdapter`.
 *
 * Covers:
 * 1. Exact 17:13:11 incident: 3 concurrent unsubmitted tool calls (`_135/_136/_137`) ->
 *    17:13:48 new `usage` -> retry batch (`_139/_140/_141`) reconciles old ghosts neutrally
 *    without touching same-batch siblings; `pendingToolCalls` returns to 0.
 * 2. Exact 18:49:54 incident: empty `Edit {}` (`_271`) reconciled by next `usage` + `_273`
 *    or by subsequent `thinking`/`answer` text delta (preserving SingleTrackStreamDeduper).
 * 3. Terminal reconciliation in `settleTurnWithReceipt` when a ghost remains at turn end.
 * 4. Anti-regression: tools that entered `onToolExecuting` (long-running tools) are NEVER
 *    reconciled even across new usage, text deltas, or additional tool calls.
 * 5. Anti-regression: Claude `tool_use -> usage -> onToolExecuting` ordering is NEVER closed
 *    prematurely when `usage` arrives before `onToolExecuting`.
 * 6. Anti-regression: `resume_replay` usage does NOT advance `usageSequence`.
 * 7. End-to-end `RemoteEngineAdapter` wiring of `onToolExecuting` -> `executingToolCallIds`.
 */
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import test from 'node:test'
import {
  REMOTE_DRIVER_BACKEND,
  REMOTE_DRIVER_PROTOCOL_VERSION,
  remoteCanonicalSha256,
  type RemoteReceiptV4,
  type RemoteSecurityEvent,
} from '@openclaude/protocol'
import type { TurnParams } from '../../engine/engineAdapter.js'
import type { EngineEvent } from '../../engine/engineEvents.js'
import type { EngineCreateOpts } from '../../engine/registry.js'
import { CreditBudgetGuard, CREDIT_EXHAUSTED_DETAIL } from '../../execEnv/creditBudget.js'
import { _setPlatformPricingLookupForTests } from '../../usageCost.js'
import {
  applyPresentationItemEvent,
  applyTextDeltaEvent,
  applyToolCallObservedStarted,
  applyUsageSecurityEvent,
  completeAdapterToolResult,
  createAdapterTurnStreamState,
  markAdapterToolExecuting,
  rawUsageFromCounters,
  settleTurnWithReceipt,
} from '../remoteAdapterHelpers.js'
import { RemoteEngineAdapter } from '../remoteEngineAdapter.js'
import type { RemoteContainerTurnOutcome, RemoteTurnHandlers } from '../remoteToolHostLifecycle.js'
import { remotePoolBackendOf, type RemotePoolBinding } from '../types.js'

const HEX64 = 'a'.repeat(64)

function makeTurnParams(events: EngineEvent[]): TurnParams {
  let ordinal = 0
  return {
    input: 'run task',
    requestId: 'req-1716',
    turnKey: 'turn-1716',
    assistantMessageId: 'asst-1716',
    thinkingMessageId: 'think-1716',
    toolUseIdToName: new Map(),
    sessionTotals: { turns: 0, totalCostUSD: 0 },
    nextDurableEventOrdinal: () => ++ordinal,
    onEvent: (ev: EngineEvent) => {
      events.push(ev)
    },
  } as unknown as TurnParams
}

function makeCreditGuard(): CreditBudgetGuard {
  return new CreditBudgetGuard({
    budgetFen: undefined,
    modelId: () => 'antigravity-gemini-4-neon-remote',
    agentId: 'main',
    composeAgentMultiplier: false,
    codexServiceTier: null,
    isLive: () => true,
    onExhausted: () => {},
  })
}

function makeReceipt(overrides: Partial<RemoteReceiptV4> = {}): RemoteReceiptV4 {
  return {
    version: 4,
    backendKind: REMOTE_DRIVER_BACKEND,
    engineId: 'antigravity',
    driverId: 'antigravity',
    driverVersion: '1.0.0',
    driverDigest: HEX64,
    uid: '3',
    containerDbId: '7',
    dockerId: 'd'.repeat(64),
    operationId: randomUUID(),
    runId: randomUUID(),
    sessionKey: 'agent:main:webchat:dm:test-1716',
    canonicalModel: 'antigravity-gemini-4-neon-remote',
    upstreamModel: 'gemini-4-neon-high',
    profileId: 'p-test',
    authEpoch: 'epoch-1',
    authorityTurnId: 'auth-turn-1',
    turnKey: 'turn-1716',
    requestId: 'req-1716',
    nativeSessionId: 'nat-sess-1',
    terminalId: 'term-1',
    status: 'success',
    nativeStatus: 'success',
    usage: {
      inputTokens: 100,
      outputTokens: 50,
      cacheReadTokens: 0,
      cacheWriteTokens: 0,
    },
    usageMode: 'per_turn',
    usageSemantics: 'antigravity_per_turn_v1',
    countersBaseline: null,
    countersFinal: { input_tokens: 100, output_tokens: 50 },
    ...overrides,
  } as RemoteReceiptV4
}

test('17:13:11 incident: 3 unsubmitted parallel calls reconciled on next usage + retry batch without touching siblings', () => {
  const events: EngineEvent[] = []
  const params = makeTurnParams(events)
  const state = createAdapterTurnStreamState(rawUsageFromCounters({}))
  const creditGuard = makeCreditGuard()
  let ord = 0
  const nextOrdinal = () => ++ord

  // 17:13:11 — 3 concurrent observed tool calls that Antigravity CLI never submits to tool-socket.
  for (const callId of ['agy_49713db51a5f_135', 'agy_49713db51a5f_136', 'agy_49713db51a5f_137']) {
    applyToolCallObservedStarted({
      callId,
      toolName: 'Read',
      arguments: { file_path: `/workspace/${callId}.ts` },
      state,
      params,
      nextOrdinal,
    })
  }
  assert.equal(state.pendingToolCalls, 3)
  assert.equal(state.usageSequence, 0)

  // 17:13:48 — new model usage arrives; ghosts are NOT closed yet at the usage event itself.
  applyUsageSecurityEvent({
    payload: {
      kind: 'usage',
      sampleId: 'u-step-2',
      scopeId: 'step-2',
      semanticsId: 'antigravity_per_turn_v1',
      rawCounters: { input_tokens: 1200, output_tokens: 80 },
    },
    billingMode: 'engine-reported',
    state,
    params,
    creditGuard,
    onThreadBaselineUpdate: () => {},
  })
  assert.equal(state.usageSequence, 1)
  assert.equal(state.pendingToolCalls, 3)

  // 17:13:48 — retry batch _139/_140/_141 starts: _139 reconciles _135/_136/_137; _140/_141 keep siblings open.
  applyToolCallObservedStarted({
    callId: 'agy_49713db51a5f_139',
    toolName: 'Read',
    arguments: { file_path: '/workspace/a.ts' },
    state,
    params,
    nextOrdinal,
  })
  assert.equal(state.pendingToolCalls, 1)
  for (const ghostId of ['agy_49713db51a5f_135', 'agy_49713db51a5f_136', 'agy_49713db51a5f_137']) {
    const entry = state.toolsById.get(ghostId)
    assert.ok(entry)
    assert.equal(entry.completed, true, `${ghostId} should be auto-reconciled`)
    assert.equal(entry.isError, false, `${ghostId} should reconcile neutrally without error`)
  }
  assert.equal(state.toolsById.get('agy_49713db51a5f_139')?.completed, false)

  applyToolCallObservedStarted({
    callId: 'agy_49713db51a5f_140',
    toolName: 'Read',
    arguments: { file_path: '/workspace/b.ts' },
    state,
    params,
    nextOrdinal,
  })
  applyToolCallObservedStarted({
    callId: 'agy_49713db51a5f_141',
    toolName: 'Read',
    arguments: { file_path: '/workspace/c.ts' },
    state,
    params,
    nextOrdinal,
  })
  assert.equal(state.pendingToolCalls, 3)
  assert.equal(state.toolsById.get('agy_49713db51a5f_139')?.completed, false)
  assert.equal(state.toolsById.get('agy_49713db51a5f_140')?.completed, false)
  assert.equal(state.toolsById.get('agy_49713db51a5f_141')?.completed, false)

  // Retried batch actually enters tool-socket execution and completes normally.
  for (const callId of ['agy_49713db51a5f_139', 'agy_49713db51a5f_140', 'agy_49713db51a5f_141']) {
    markAdapterToolExecuting(state, callId)
    completeAdapterToolResult({
      callId,
      toolName: 'Read',
      content: [{ type: 'text', text: 'file ok' }],
      isError: false,
      state,
      finalized: false,
      nextOrdinal,
      onEvent: params.onEvent,
    })
  }
  assert.equal(state.pendingToolCalls, 0)
  for (const entry of state.toolsById.values()) {
    assert.equal(entry.completed, true)
    assert.equal(entry.isError, false)
  }
})

test('18:49:54 incident: empty Edit {} (_271) reconciled by new usage + _273 or by thinking/answer textDelta without breaking dedup', () => {
  // (a) Reconciled by new usage + _273
  {
    const events: EngineEvent[] = []
    const params = makeTurnParams(events)
    const state = createAdapterTurnStreamState(rawUsageFromCounters({}))
    const creditGuard = makeCreditGuard()
    let ord = 0
    const nextOrdinal = () => ++ord

    applyToolCallObservedStarted({
      callId: 'agy_49713db51a5f_271',
      toolName: 'Edit',
      arguments: {},
      state,
      params,
      nextOrdinal,
    })
    assert.equal(state.pendingToolCalls, 1)

    applyUsageSecurityEvent({
      payload: {
        kind: 'usage',
        sampleId: 'u-edit-retry',
        scopeId: 'edit-retry',
        semanticsId: 'antigravity_per_turn_v1',
        rawCounters: { input_tokens: 500, output_tokens: 40 },
      },
      billingMode: 'engine-reported',
      state,
      params,
      creditGuard,
      onThreadBaselineUpdate: () => {},
    })
    applyToolCallObservedStarted({
      callId: 'agy_49713db51a5f_273',
      toolName: 'Edit',
      arguments: { file_path: '/workspace/a.ts', old_string: 'x', new_string: 'y' },
      state,
      params,
      nextOrdinal,
    })
    assert.equal(state.toolsById.get('agy_49713db51a5f_271')?.completed, true)
    assert.equal(state.toolsById.get('agy_49713db51a5f_271')?.isError, false)
    assert.equal(state.pendingToolCalls, 1)

    markAdapterToolExecuting(state, 'agy_49713db51a5f_273')
    completeAdapterToolResult({
      callId: 'agy_49713db51a5f_273',
      toolName: 'Edit',
      content: [{ type: 'text', text: 'edited' }],
      isError: false,
      state,
      finalized: false,
      nextOrdinal,
      onEvent: params.onEvent,
    })
    assert.equal(state.pendingToolCalls, 0)
  }

  // (b) Reconciled by subsequent thinking delta, emitted BEFORE the thinking block, preserving dual-channel dedup
  {
    const events: EngineEvent[] = []
    const params = makeTurnParams(events)
    const state = createAdapterTurnStreamState(rawUsageFromCounters({}))
    let ord = 0
    const nextOrdinal = () => ++ord

    applyToolCallObservedStarted({
      callId: 'agy_49713db51a5f_271',
      toolName: 'Edit',
      arguments: {},
      state,
      params,
      nextOrdinal,
    })
    applyTextDeltaEvent({
      channel: 'reasoning',
      delta: '重新编辑目标文件',
      source: 'presentation',
      state,
      params,
      nextOrdinal,
    })
    // Opposite channel sends the exact same delta -> must still be deduplicated!
    applyTextDeltaEvent({
      channel: 'reasoning',
      delta: '重新编辑目标文件',
      source: 'security',
      state,
      params,
      nextOrdinal,
    })

    assert.equal(state.pendingToolCalls, 0)
    assert.equal(state.toolsById.get('agy_49713db51a5f_271')?.completed, true)
    assert.equal(state.toolsById.get('agy_49713db51a5f_271')?.isError, false)
    assert.equal(state.thinkingBuf, '重新编辑目标文件')

    const blockKinds = events
      .filter((e): e is Extract<EngineEvent, { kind: 'block' }> => e.kind === 'block')
      .map((e) => e.block.kind)
    assert.deepEqual(blockKinds, ['tool_use', 'tool_result', 'thinking'])
  }
})

test('settleTurnWithReceipt reconciles remaining unsubmitted observed tools neutrally before terminal event', () => {
  const events: EngineEvent[] = []
  const params = makeTurnParams(events)
  const state = createAdapterTurnStreamState(rawUsageFromCounters({}))
  const creditGuard = makeCreditGuard()
  let ord = 0
  const nextOrdinal = () => ++ord

  applyToolCallObservedStarted({
    callId: 'ghost-tail-1',
    toolName: 'Read',
    arguments: { file_path: '/workspace/a.ts' },
    state,
    params,
    nextOrdinal,
  })
  assert.equal(state.pendingToolCalls, 1)

  const summary = settleTurnWithReceipt({
    receipt: makeReceipt(),
    durationMs: 120,
    userCancelled: false,
    billingMode: 'engine-reported',
    engineSessionId: 'eng-1',
    currentThreadBaseline: rawUsageFromCounters({}),
    state,
    params,
    creditGuard,
    nextOrdinal,
    commitSwarmBoard: () => {},
    emitBilling: () => {},
    onThreadBaselineUpdate: () => {},
  })

  assert.equal(state.pendingToolCalls, 0)
  assert.equal(summary.tools.length, 1)
  assert.equal(summary.tools[0]?.completed, true)
  assert.equal(summary.tools[0]?.isError, false)

  const toolResultIdx = events.findIndex((e) => e.kind === 'block' && e.block.kind === 'tool_result')
  const finalIdx = events.findIndex((e) => e.kind === 'final')
  assert.ok(toolResultIdx >= 0 && finalIdx > toolResultIdx, 'tool_result should emit before final')
})

test('anti-regression: tools that entered onToolExecuting and Claude tool_use -> usage -> onToolExecuting are NEVER prematurely closed', () => {
  const events: EngineEvent[] = []
  const params = makeTurnParams(events)
  const state = createAdapterTurnStreamState(rawUsageFromCounters({}))
  const creditGuard = makeCreditGuard()
  let ord = 0
  const nextOrdinal = () => ++ord

  // Claude ordering: tool_use -> usage -> onToolExecuting
  applyToolCallObservedStarted({
    callId: 'claude_call_1',
    toolName: 'Bash',
    arguments: { command: 'sleep 30' },
    state,
    params,
    nextOrdinal,
  })
  applyToolCallObservedStarted({
    callId: 'claude_call_2',
    toolName: 'Read',
    arguments: { file_path: '/workspace/x.ts' },
    state,
    params,
    nextOrdinal,
  })
  // Usage arrives right after tool_use (before onToolExecuting).
  applyUsageSecurityEvent({
    payload: {
      kind: 'usage',
      sampleId: 'claude-msg-1',
      scopeId: 'msg-1',
      semanticsId: 'claude_per_turn_v1',
      rawCounters: { input_tokens: 800, output_tokens: 150 },
    },
    billingMode: 'engine-reported',
    state,
    params,
    creditGuard,
    onThreadBaselineUpdate: () => {},
  })
  assert.equal(state.pendingToolCalls, 2)
  assert.equal(state.toolsById.get('claude_call_1')?.completed, false)
  assert.equal(state.toolsById.get('claude_call_2')?.completed, false)

  // Both enter onToolExecuting.
  markAdapterToolExecuting(state, 'claude_call_1')
  markAdapterToolExecuting(state, 'claude_call_2')

  // Even if another usage, textDelta, or toolCallObserved occurs while claude_call_1 is still executing,
  // it MUST NOT be auto-closed because it is in executingToolCallIds.
  applyUsageSecurityEvent({
    payload: {
      kind: 'usage',
      sampleId: 'claude-msg-2',
      scopeId: 'msg-2',
      semanticsId: 'claude_per_turn_v1',
      rawCounters: { input_tokens: 900, output_tokens: 160 },
    },
    billingMode: 'engine-reported',
    state,
    params,
    creditGuard,
    onThreadBaselineUpdate: () => {},
  })
  applyTextDeltaEvent({
    channel: 'reasoning',
    delta: 'still running long tool',
    state,
    params,
    nextOrdinal,
  })
  applyToolCallObservedStarted({
    callId: 'claude_call_3',
    toolName: 'Read',
    arguments: { file_path: '/workspace/y.ts' },
    state,
    params,
    nextOrdinal,
  })

  assert.equal(state.toolsById.get('claude_call_1')?.completed, false)
  assert.equal(state.toolsById.get('claude_call_2')?.completed, false)
  assert.equal(state.toolsById.get('claude_call_3')?.completed, false)
  assert.equal(state.pendingToolCalls, 3)
})

test('anti-regression: resume_replay usage does not advance usageSequence', () => {
  const events: EngineEvent[] = []
  const params = makeTurnParams(events)
  const state = createAdapterTurnStreamState(rawUsageFromCounters({}))
  const creditGuard = makeCreditGuard()
  let ord = 0
  const nextOrdinal = () => ++ord

  applyToolCallObservedStarted({
    callId: 'call-1',
    toolName: 'Read',
    arguments: { file_path: '/workspace/a.ts' },
    state,
    params,
    nextOrdinal,
  })
  applyUsageSecurityEvent({
    payload: {
      kind: 'usage',
      sampleId: 'u-replay',
      scopeId: 'resume_replay',
      semanticsId: 'codex_cumulative_v1',
      rawCounters: { input_tokens: 5000, output_tokens: 500 },
    },
    billingMode: 'engine-reported',
    state,
    params,
    creditGuard,
    onThreadBaselineUpdate: () => {},
  })
  assert.equal(state.usageSequence, 0)

  applyToolCallObservedStarted({
    callId: 'call-2',
    toolName: 'Read',
    arguments: { file_path: '/workspace/b.ts' },
    state,
    params,
    nextOrdinal,
  })
  assert.equal(state.toolsById.get('call-1')?.completed, false)
  assert.equal(state.pendingToolCalls, 2)
})

test('RemoteEngineAdapter wires onToolExecuting so executing tools stay protected while unsubmitted ghosts reconcile', async () => {
  const opId = randomUUID()
  const runId = randomUUID()
  const sessionKey = `agent:main:webchat:dm:adapter-1716-${randomUUID().slice(0, 8)}`
  const canonicalModel = 'antigravity-gemini-4-neon-remote'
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
    upstreamModel: 'gemini-4-neon-high',
    driverId: 'antigravity',
    engineId: 'antigravity',
    authorityEngine: 'antigravity',
    driverVersion: '1.0.0',
    driverDigest: HEX64,
    coreDigest: HEX64,
    probeFingerprint: HEX64,
    manifestSha256: HEX64,
    generation: '1',
    profileId: 'p-1716',
    authEpoch: 'epoch-1',
    capability: HEX64,
    expiresAt: Date.now() + 600_000,
  }
  const executionBackend = remotePoolBackendOf(binding)

  const adapter = new RemoteEngineAdapter(
    {
      agentId: 'main',
      sessionKey,
      model: canonicalModel,
      executionBackend,
    } as unknown as EngineCreateOpts,
    { binding, keyring: new Map([['test-key', new Uint8Array(32)]]) },
  )

  const receipt = makeReceipt({ operationId: opId, runId, sessionKey })
  let pendingAfterGhost = -1
  let pendingAfterRetryStart = -1
  let pendingWhileLongExec = -1
  let longCompletedBeforeResult: boolean | undefined

  const makeSec = (seq: number, payload: RemoteSecurityEvent['payload']): RemoteSecurityEvent => ({
    protocolVersion: REMOTE_DRIVER_PROTOCOL_VERSION,
    operationId: opId,
    generation: '1',
    profileId: 'p-1716',
    authEpoch: 'epoch-1',
    authorityTurnId: 'auth-turn-1',
    nativeSessionId: 'nat-sess-1',
    seq,
    rawFrameRef: { channel: 'native', frameSeq: seq, sha256: HEX64 },
    driverId: 'antigravity',
    driverVersion: '1.0.0',
    payload,
  })

  const laneStub = (adapter as unknown as { lane: Record<string, unknown> }).lane
  laneStub.stopLane = async () => {}
  laneStub.validateTurnSubmission = () => ({
    payload: { executionDescriptor: { executionBackend, supportsVision: false, supportedEfforts: [] } },
    prompt: 'go',
  })
  laneStub.resolveClientToolName = (name: string) => name
  laneStub.executeTurn = async (
    _validated: unknown,
    handlers: RemoteTurnHandlers,
  ): Promise<RemoteContainerTurnOutcome> => {
    handlers.onNativeSession('nat-sess-1')
    handlers.onSubmitted()

    const ghostArgs = { file_path: '/workspace/ghost.ts' }
    handlers.onSecurityEvent(
      makeSec(1, {
        kind: 'toolCallObserved',
        phase: 'started',
        callId: 'ghost_135',
        name: 'Read',
        arguments: ghostArgs,
        argsHash: remoteCanonicalSha256(ghostArgs),
      }),
    )
    pendingAfterGhost = adapter.pendingToolCalls

    handlers.onSecurityEvent(
      makeSec(2, {
        kind: 'usage',
        sampleId: 'u-1',
        scopeId: 'step-1',
        semanticsId: 'antigravity_per_turn_v1',
        rawCounters: { input_tokens: 200, output_tokens: 30 },
      }),
    )

    const realArgs = { command: 'npm test' }
    handlers.onSecurityEvent(
      makeSec(3, {
        kind: 'toolCallObserved',
        phase: 'started',
        callId: 'real_139',
        name: 'Bash',
        arguments: realArgs,
        argsHash: remoteCanonicalSha256(realArgs),
      }),
    )
    pendingAfterRetryStart = adapter.pendingToolCalls

    // real_139 enters tool-socket execution -> must NOT be closed by subsequent textDelta.
    handlers.onToolExecuting?.({
      callId: 'real_139',
      clientToolName: 'Bash',
      remoteAlias: 'Bash',
      arguments: realArgs,
    })
    handlers.onSecurityEvent(
      makeSec(4, {
        kind: 'textDelta',
        channel: 'reasoning',
        delta: 'observing real tool',
      }),
    )
    pendingWhileLongExec = adapter.pendingToolCalls
    longCompletedBeforeResult = adapter
      .getPartialSnapshot()
      .completedTools.find((t) => t.toolUseId === 'real_139')?.completed

    handlers.onToolExecuted?.({
      callId: 'real_139',
      clientToolName: 'Bash',
      remoteAlias: 'Bash',
      result: { content: [{ type: 'text', text: 'PASS' }], isError: false },
    })

    return {
      kind: 'settled',
      receipt,
      outcome: { kind: 'ok' } as RemoteContainerTurnOutcome extends { kind: 'settled'; outcome: infer O } ? O : never,
      nativeSessionId: 'nat-sess-1',
    }
  }

  const events: EngineEvent[] = []
  const params = makeTurnParams(events)
  const turnRun = adapter.submitTurn({
    ...params,
    modelAuthority: {
      executionDescriptor: { executionBackend },
    },
  } as TurnParams)

  const summary = await turnRun.summary
  await adapter.shutdown()
  assert.ok(summary)
  assert.equal(pendingAfterGhost, 1)
  assert.equal(pendingAfterRetryStart, 1, 'ghost_135 reconciled when real_139 started after usage')
  assert.equal(pendingWhileLongExec, 1, 'executing real_139 stayed open during textDelta')
  assert.equal(longCompletedBeforeResult, false)
  assert.equal(adapter.pendingToolCalls, 0)
  assert.equal(summary.tools.length, 2)
  assert.deepEqual(
    summary.tools.map((t) => ({ id: t.toolUseId, completed: t.completed, isError: t.isError })),
    [
      { id: 'ghost_135', completed: true, isError: false },
      { id: 'real_139', completed: true, isError: false },
    ],
  )
})

test('OCV5-1729: RemoteEngineAdapter reconciles dangling tools on cancel/shutdown/end while preserving in-flight executing tools on crash', async () => {
  const scenarios = ['abandoned-cancel', 'shutdown', 'throw', 'handle-end'] as const
  for (const scenario of scenarios) {
    const opId = randomUUID()
    const runId = randomUUID()
    const sessionKey = `agent:main:webchat:dm:test-1729-${scenario}`
    const canonicalModel = 'antigravity-gemini-4-neon-remote'
    const binding: RemotePoolBinding = {
      version: REMOTE_DRIVER_PROTOCOL_VERSION,
      backendKind: REMOTE_DRIVER_BACKEND,
      operationId: opId,
      runId,
      sessionKey,
      canonicalModel,
      upstreamModel: 'gemini-4-neon-high',
      uid: '3',
      containerDbId: '7',
      dockerId: 'd'.repeat(64),
      driverId: 'antigravity',
      engineId: 'antigravity',
      authorityEngine: 'antigravity',
      driverVersion: '1.0.0',
      driverDigest: HEX64,
      coreDigest: HEX64,
      probeFingerprint: HEX64,
      manifestSha256: HEX64,
      generation: '1',
      profileId: 'p-1729',
      authEpoch: 'epoch-1',
      capability: HEX64,
      expiresAt: Date.now() + 600_000,
    }
    const executionBackend = remotePoolBackendOf(binding)
    const adapter = new RemoteEngineAdapter(
      {
        agentId: 'main',
        sessionKey,
        model: canonicalModel,
        executionBackend,
      } as unknown as EngineCreateOpts,
      { binding, keyring: new Map([['test-key', new Uint8Array(32)]]) },
    )
    adapter.on('error', () => {})

    const makeSec = (seq: number, payload: RemoteSecurityEvent['payload']): RemoteSecurityEvent => ({
      protocolVersion: REMOTE_DRIVER_PROTOCOL_VERSION,
      operationId: opId,
      generation: '1',
      profileId: 'p-1729',
      authEpoch: 'epoch-1',
      authorityTurnId: 'auth-turn-1729',
      nativeSessionId: 'nat-sess-1729',
      seq,
      rawFrameRef: { channel: 'native', frameSeq: seq, sha256: HEX64 },
      driverId: 'antigravity',
      driverVersion: '1.0.0',
      payload,
    })

    let releaseTurn!: (outcome: RemoteContainerTurnOutcome) => void
    const laneStub = (adapter as unknown as { lane: Record<string, unknown> }).lane
    laneStub.interrupt = () => true
    laneStub.stopLane = async () => {}
    laneStub.validateTurnSubmission = () => ({
      payload: { executionDescriptor: { executionBackend, supportsVision: false, supportedEfforts: [] } },
      prompt: 'go',
    })
    laneStub.resolveClientToolName = (name: string) => name

    let emittedObserved = false
    laneStub.executeTurn = async (
      _req: unknown,
      handlers: RemoteTurnHandlers,
    ): Promise<RemoteContainerTurnOutcome> => {
      handlers.onNativeSession('nat-sess-1729')
      handlers.onSubmitted()
      handlers.onSecurityEvent?.(makeSec(1, {
        kind: 'toolCallObserved',
        callId: 'obs_only_1',
        name: 'Read',
        phase: 'started',
        arguments: { file_path: '/workspace/a.ts' },
        argsHash: HEX64,
      }))
      handlers.onSecurityEvent?.(makeSec(2, {
        kind: 'toolCallObserved',
        callId: 'exec_running_2',
        name: 'Bash',
        phase: 'started',
        arguments: { command: 'sleep 30' },
        argsHash: HEX64,
      }))
      handlers.onToolExecuting?.({
        callId: 'exec_running_2',
        clientToolName: 'Bash',
        remoteAlias: 'Bash',
        arguments: { command: 'sleep 30' },
      })
      emittedObserved = true

      if (scenario === 'abandoned-cancel') {
        adapter.interrupt('user')
        return { kind: 'abandoned', nativeSessionId: 'nat-sess-1729' }
      }
      if (scenario === 'shutdown') {
        adapter.beginPlannedShutdown()
        return { kind: 'abandoned', nativeSessionId: 'nat-sess-1729' }
      }
      if (scenario === 'throw') {
        throw new Error('REMOTE_STREAM_BROKEN')
      }
      return await new Promise<RemoteContainerTurnOutcome>((resolve) => {
        releaseTurn = resolve
      })
    }

    const events: EngineEvent[] = []
    const params = makeTurnParams(events)
    const turnRun = adapter.submitTurn({
      ...params,
      modelAuthority: {
        executionDescriptor: { executionBackend },
      },
    } as TurnParams)
    void turnRun.submitted.catch(() => {})

    if (scenario === 'handle-end') {
      while (!emittedObserved) await new Promise((r) => setTimeout(r, 0))
      assert.equal(turnRun.pendingToolCalls, 2)
      turnRun.end()
      releaseTurn({ kind: 'abandoned', nativeSessionId: 'nat-sess-1729' })
    }

    await turnRun.summary
    await adapter.shutdown()

    assert.equal(turnRun.pendingToolCalls, 0, `${scenario}: pendingToolCalls must return to 0`)
    const snap = turnRun.getPartialSnapshot()
    assert.equal(snap.completedTools.length, 2, `${scenario}: both tools present in snapshot`)
    const obsTool = snap.completedTools.find((t) => t.toolUseId === 'obs_only_1')
    const execTool = snap.completedTools.find((t) => t.toolUseId === 'exec_running_2')
    assert.equal(obsTool?.completed, true, `${scenario}: observed-only ghost tool reconciled to completed=true`)
    assert.equal(obsTool?.isError, false, `${scenario}: observed-only ghost tool reconciled neutrally`)

    const resultIds = events
      .filter((e): e is Extract<EngineEvent, { kind: 'block' }> => e.kind === 'block' && e.block.kind === 'tool_result')
      .map((e) => (e.block.kind === 'tool_result' ? e.block.toolUseBlockId : ''))
    if (scenario === 'throw') {
      assert.equal(
        execTool?.completed,
        false,
        'throw: in-flight executing tool stays completed=false on crash snapshot (INC-20261116-REMOTE-V4-FENCE-ORPHAN)',
      )
      assert.deepEqual(
        new Set(resultIds),
        new Set(['obs_only_1']),
        'throw: closes observed-only ghost without fabricating tool_result for crashed executing tool',
      )
    } else {
      assert.equal(execTool?.completed, true, `${scenario}: executing tool reconciled to completed=true`)
      assert.equal(execTool?.isError, false, `${scenario}: executing tool reconciled neutrally`)
      assert.deepEqual(
        new Set(resultIds),
        new Set(['obs_only_1', 'exec_running_2']),
        `${scenario}: emitted closing tool_result blocks`,
      )
    }
    if (scenario === 'abandoned-cancel') {
      let lastResultIdx = -1
      for (let i = events.length - 1; i >= 0; i -= 1) {
        const ev = events[i]
        if (ev?.kind === 'block' && ev.block.kind === 'tool_result') {
          lastResultIdx = i
          break
        }
      }
      const errIdx = events.findIndex((e) => e.kind === 'error')
      assert.ok(lastResultIdx >= 0 && errIdx > lastResultIdx, 'tool_result blocks emit before error event')
    }
  }
})

test('pool behavior: exhausted budget is not a user cancel in summary, terminal and usage sideband', async (t) => {
  _setPlatformPricingLookupForTests(async () => ({
    inputPerMtok: '100', outputPerMtok: '1000', cacheReadPerMtok: '10',
    cacheWritePerMtok: '0', multiplier: '1.000',
  }))
  t.after(() => _setPlatformPricingLookupForTests(null))
  for (const exhausted of [true, false]) {
    const events: EngineEvent[] = []
    const billing: { status: string; terminalCode?: string }[] = []
    let stopped = false
    const creditGuard = new CreditBudgetGuard({
      budgetFen: exhausted ? 1n : undefined, modelId: () => 'gpt-6.3-astra-remote',
      composeAgentMultiplier: false, isLive: () => true, onExhausted: () => { stopped = true },
    })
    creditGuard.observe({ inputTokens: 1_000_000, outputTokens: 50 })
    await new Promise<void>(resolve => setImmediate(resolve))
    assert.equal(stopped, exhausted)
    const receipt = makeReceipt({
      engineId: 'codex', driverId: 'codex', nativeStatus: 'interrupted', status: 'error',
      usage: { inputTokens: 1_000_000, outputTokens: 50, cacheReadTokens: 0, cacheWriteTokens: 0 },
    })
    const summary = settleTurnWithReceipt({
      receipt, params: makeTurnParams(events), durationMs: 16, userCancelled: !exhausted,
      billingMode: 'engine-reported', engineSessionId: 'session',
      currentThreadBaseline: rawUsageFromCounters({}),
      state: createAdapterTurnStreamState(rawUsageFromCounters({})),
      creditGuard, commitSwarmBoard: () => {}, emitBilling: event => billing.push(event),
      onThreadBaselineUpdate: () => {},
    })
    assert.equal(summary.isError, true)
    assert.equal(summary.stopReason, exhausted ? 'error' : 'aborted')
    assert.equal(summary.errorClass, exhausted ? 'insufficient_credits' : undefined)
    assert.equal(summary.terminalReason, exhausted ? undefined : 'aborted_streaming')
    assert.equal(summary.usage.inputTokens, receipt.usage.inputTokens)
    assert.equal(receipt.nativeStatus, 'interrupted')
    assert.equal(billing.length, 1)
    assert.equal(billing[0]?.status, exhausted ? 'success' : 'error')
    assert.equal(billing[0]?.terminalCode, exhausted ? undefined : 'USER_CANCELLED')
    const error = events.find(e => e.kind === 'error')
    assert.equal(error?.error, exhausted ? CREDIT_EXHAUSTED_DETAIL : 'Turn cancelled by user')
  }
})

test('pool behavior: compaction status is balanced on completion and does not survive an error', () => {
  for (const terminal of ['compaction', 'error'] as const) {
    const events: EngineEvent[] = []
    const params = makeTurnParams(events)
    const state = createAdapterTurnStreamState(rawUsageFromCounters({}))
    const emit = (item: Parameters<typeof applyPresentationItemEvent>[0]['item']) =>
      applyPresentationItemEvent({
        item, state, engineName: 'codex', nativeId: null, requestId: params.requestId, onEvent: params.onEvent,
      })
    emit({ kind: 'status', code: 'compacting' })
    emit({ kind: 'status', code: 'compacting' })
    emit({ kind: terminal })
    assert.deepEqual(events.filter(e => e.kind === 'turn_status').map(e => e.status), ['compacting', null])
    assert.equal(events.filter(e => e.kind === 'context_compacted').length, terminal === 'compaction' ? 1 : 0)
  }
})
