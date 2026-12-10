/**
 * Regression tests for DurableAgentGroup Turn Tape byte/count governance (P1 #4).
 *
 * Run: npx tsx --test packages/gateway/src/delegate/__tests__/settlementTapeBudget.test.ts
 */
import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import type { DurableAgentGroup, DurableRuntimeEvent } from '@openclaude/protocol'
import type { RunDelegateInput } from '../../delegatePolicy.js'
import {
  DELEGATE_TRANSCRIPT_WARN_BYTES,
  coalesceDelegateTranscript,
  estimateTranscriptBytes,
} from '../../delegateProgress.js'
import type { AgentSession } from '../../sessionTypes.js'
import type {
  DelegateProgressContext,
  DelegateRuntimeDeps,
  DelegateRuntimeHost,
  DelegateTurnBuffers,
  DelegateTurnOutcome,
} from '../runtimeTypes.js'
import {
  buildDurableDelegateGroup,
  emitAndBuildCompletedDelegateResult,
} from '../settlementAndCallback.js'
import {
  DELEGATE_RUNTIME_EVENTS_MAX_BYTES,
  DELEGATE_RUNTIME_EVENTS_MAX_COUNT,
  DELEGATE_SILENT_RUNTIME_EVENTS_MAX_BYTES,
  DELEGATE_TRANSCRIPT_MAX_BYTES,
  coalesceCcbStreamRuntimeEvents,
  estimateJsonBytes,
  governDelegateRuntimeEvents,
  governDelegateTranscript,
} from '../settlementTapeBudget.js'

function makeCcbDeltaEvent(
  ordinal: number,
  index: number,
  delta:
    | { type: 'text_delta'; text: string }
    | { type: 'thinking_delta'; thinking: string }
    | { type: 'input_json_delta'; partial_json: string },
  sessionId = 'ccb-sess-1',
): DurableRuntimeEvent {
  return {
    ordinal,
    observedAt: 1_783_950_000_000 + ordinal,
    source: 'ccb',
    payload: {
      type: 'stream_event',
      session_id: sessionId,
      parent_tool_use_id: null,
      event: {
        type: 'content_block_delta',
        index,
        delta,
      },
    },
  }
}

function make6000CcbStreamFixture(opts: {
  includeHugeToolOutput?: boolean
  includeError?: boolean
  includeLateTail?: boolean
}): {
  runtimeEvents: DurableRuntimeEvent[]
  transcript: unknown[]
  rawOutput: string
} {
  const runtimeEvents: DurableRuntimeEvent[] = []
  const transcript: unknown[] = []
  let ordinal = 0

  runtimeEvents.push({
    ordinal: ordinal++,
    observedAt: 1_783_950_000_000,
    source: 'ccb',
    payload: {
      type: 'system',
      subtype: 'init',
      session_id: 'ccb-sess-1',
      tools: ['Read', 'Grep', 'Bash'],
      padding: 'x'.repeat(256),
    },
  })

  // 2,000 thinking deltas + 2,000 input_json_delta + 1,980 text_delta = 5,980 delta events
  for (let i = 0; i < 2_000; i++) {
    const chunk = `思${i % 10}`
    runtimeEvents.push(makeCcbDeltaEvent(ordinal++, 0, { type: 'thinking_delta', thinking: chunk }))
    transcript.push({ kind: 'thinking', text: chunk })
  }

  runtimeEvents.push({
    ordinal: ordinal++,
    observedAt: 1_783_950_002_500,
    source: 'ccb',
    payload: {
      type: 'stream_event',
      session_id: 'ccb-sess-1',
      parent_tool_use_id: null,
      event: {
        type: 'content_block_start',
        index: 1,
        content_block: { type: 'tool_use', id: 'tool-read-1', name: 'Read', input: {} },
      },
    },
  })

  for (let i = 0; i < 2_000; i++) {
    const chunk = i === 0 ? '{"file_path":"/tmp/' : i === 1999 ? 'a.ts"}' : 'x'
    runtimeEvents.push(
      makeCcbDeltaEvent(ordinal++, 1, { type: 'input_json_delta', partial_json: chunk }),
    )
    transcript.push({
      kind: 'tool_use',
      blockId: 'tool-read-1',
      toolName: 'Read',
      inputPreview: '/tmp/a.ts',
      partialJsonDelta: chunk,
      partialJsonOffset: i,
      partial: true,
    })
  }

  const toolResultText = opts.includeHugeToolOutput
    ? `tool-output:${'A'.repeat(320 * 1024)}`
    : `tool-output:${'A'.repeat(12 * 1024)}`

  runtimeEvents.push({
    ordinal: ordinal++,
    observedAt: 1_783_950_005_000,
    source: 'ccb',
    payload: {
      type: 'assistant',
      session_id: 'ccb-sess-1',
      message: {
        role: 'assistant',
        content: [
          { type: 'tool_use', id: 'tool-read-1', name: 'Read', input: { file_path: '/tmp/a.ts' } },
        ],
      },
    },
  })
  runtimeEvents.push({
    ordinal: ordinal++,
    observedAt: 1_783_950_005_100,
    source: 'ccb',
    payload: {
      type: 'user',
      session_id: 'ccb-sess-1',
      message: {
        role: 'user',
        content: [{ type: 'tool_result', tool_use_id: 'tool-read-1', content: toolResultText }],
      },
    },
  })
  transcript.push({
    kind: 'tool_use',
    blockId: 'tool-read-1',
    toolName: 'Read',
    inputPreview: '{"file_path":"/tmp/a.ts"}',
    inputJson: { file_path: '/tmp/a.ts' },
    partial: false,
  })
  transcript.push({
    kind: 'tool_result',
    blockId: 'tool-read-1',
    toolName: 'Read',
    output: toolResultText,
    isError: false,
  })

  let rawOutput = ''
  for (let i = 0; i < 1_990; i++) {
    const chunk = `词${i % 10}`
    rawOutput += chunk
    runtimeEvents.push(makeCcbDeltaEvent(ordinal++, 2, { type: 'text_delta', text: chunk }))
    transcript.push({ kind: 'text', text: chunk })
  }

  if (opts.includeError) {
    runtimeEvents.push({
      ordinal: ordinal++,
      observedAt: 1_783_950_008_000,
      source: 'ccb',
      payload: { type: 'assistant_error', error: 'upstream rate limit recovered' },
    })
    transcript.push({ kind: 'error', error: 'upstream rate limit recovered' })
  }

  runtimeEvents.push({
    ordinal: ordinal++,
    observedAt: 1_783_950_009_000,
    source: 'ccb',
    payload: {
      type: 'result',
      subtype: 'success',
      is_error: false,
      result: rawOutput,
      total_cost_usd: 0.01,
    },
  })
  transcript.push({
    kind: 'final',
    meta: { cost: 0.01, inputTokens: 100, outputTokens: 200, turn: 1 },
  })

  if (opts.includeLateTail) {
    runtimeEvents.push({
      ordinal: ordinal++,
      observedAt: 1_783_950_009_500,
      source: 'ccb',
      payload: {
        type: 'system',
        subtype: 'bash_output_tail',
        tool_use_id: 'bash-tail-1',
        tail: 'final-tail-line',
      },
    })
  }

  return { runtimeEvents, transcript, rawOutput }
}

function makeDeps(): DelegateRuntimeDeps {
  return {
    coalesceDelegateTranscript,
    estimateTranscriptBytes,
    DELEGATE_TRANSCRIPT_WARN_BYTES,
    isDelegateInflightSurfaceEffective: () => false,
  } as unknown as DelegateRuntimeDeps
}

function makeHost(
  warns: Array<{ msg: string; meta?: Record<string, unknown> }>,
): DelegateRuntimeHost {
  return {
    log: {
      debug: () => {},
      info: () => {},
      warn: (msg: string, meta?: Record<string, unknown>) => {
        warns.push({ msg, meta })
      },
      error: () => {},
    },
  } as unknown as DelegateRuntimeHost
}

describe('settlementTapeBudget — DurableAgentGroup P1 #4 governance', () => {
  it('roundtable streamProgress:false drops 6,000+ CCB stream events & mirrors, shrinking multi-MB payload to a few KB', () => {
    const fixture = make6000CcbStreamFixture({
      includeHugeToolOutput: true,
      includeError: true,
      includeLateTail: true,
    })
    assert.ok(fixture.runtimeEvents.length >= 5_995, 'fixture simulates ~6,000 CCB events')
    const rawTotalBytes = estimateJsonBytes({
      runtimeEvents: fixture.runtimeEvents,
      transcript: fixture.transcript,
      resultSummary: fixture.rawOutput,
    })
    assert.ok(rawTotalBytes > 2 * 1024 * 1024, `raw fixture should be >2 MB, got ${rawTotalBytes}`)

    const warns: Array<{ msg: string; meta?: Record<string, unknown> }> = []
    const { durableGroup } = buildDurableDelegateGroup(makeHost(warns), makeDeps(), {
      input: {
        targetAgentId: 'main',
        sourceAgent: 'main',
        goal: 'roundtable seat critique',
        depth: 0,
        streamProgress: false,
        readOnly: true,
        delegationGuardOwnerKey: 'roundtable:rt-123:member-1',
        sessionKey: 'agent:main:delegate:rt-123-critic-abcd',
      } as RunDelegateInput,
      progressRunId: 'dlg-rt-6k',
      progressTargetKey: 'agent:main:webchat:dm:ws-1',
      buffers: {
        durableTranscript: fixture.transcript,
        durableRuntimeEvents: fixture.runtimeEvents,
        durableEngineBillings: [],
        durableGoalUsageRecords: [],
        getLastChildActivityAt: () => Date.now(),
        markChildActivity: () => {},
      },
      outcome: {
        output: fixture.rawOutput,
        error: '',
        timedOut: false,
        cancelled: false,
        submitSettled: true,
        turnStartedAt: Date.now() - 1_000,
        liveEngineBilling: null,
        liveSettleTask: null,
        liveExternalBilling: null,
      },
      hasEngineBillingAdmission: false,
    })

    const groupBytes = estimateJsonBytes(durableGroup)
    assert.ok(
      groupBytes < 16 * 1024,
      `Roundtable DurableAgentGroup must be <16 KB, got ${groupBytes} bytes`,
    )
    assert.equal(
      durableGroup.transcript,
      undefined,
      'Roundtable omits transcript/childBlocks mirror',
    )
    const rtEvents = durableGroup.runtimeEvents ?? []
    assert.ok(rtEvents.length <= 3, `only terminal/error/tail kept, got ${rtEvents.length}`)
    assert.ok(estimateJsonBytes(rtEvents) <= DELEGATE_SILENT_RUNTIME_EVENTS_MAX_BYTES)
    assert.ok(
      rtEvents.some((e) => (e.payload as { type?: string })?.type === 'assistant_error'),
      'error event retained',
    )
    assert.ok(
      rtEvents.some((e) => (e.payload as { subtype?: string })?.subtype === 'bash_output_tail'),
      'bash_output_tail retained',
    )
    assert.ok(
      rtEvents.some((e) => (e.payload as { type?: string })?.type === 'result'),
      'terminal result summary retained',
    )
    assert.ok(
      warns.some((w) => w.msg === 'delegate runtimeEvents compacted'),
      'compaction emits warn log',
    )
  })

  it('normal delegate (streamProgress:true) coalesces 6,000 CCB stream deltas and preserves text/tool/error/tail in order within budget', () => {
    const fixture = make6000CcbStreamFixture({
      includeHugeToolOutput: false,
      includeError: true,
      includeLateTail: true,
    })
    assert.ok(fixture.runtimeEvents.length >= 5_995)

    const coalesced = coalesceCcbStreamRuntimeEvents(fixture.runtimeEvents)
    assert.ok(coalesced.length < 20, `6,000 deltas collapse to <20 events, got ${coalesced.length}`)

    const warns: Array<{ msg: string; meta?: Record<string, unknown> }> = []
    const { durableGroup } = buildDurableDelegateGroup(makeHost(warns), makeDeps(), {
      input: {
        targetAgentId: 'coding-assistant',
        sourceAgent: 'main',
        goal: 'implement feature',
        depth: 0,
        streamProgress: true,
      } as RunDelegateInput,
      progressRunId: 'dlg-normal-6k',
      progressTargetKey: 'agent:main:webchat:dm:ws-2',
      buffers: {
        durableTranscript: fixture.transcript,
        durableRuntimeEvents: fixture.runtimeEvents,
        durableEngineBillings: [],
        durableGoalUsageRecords: [],
        getLastChildActivityAt: () => Date.now(),
        markChildActivity: () => {},
      },
      outcome: {
        output: fixture.rawOutput,
        error: '',
        timedOut: false,
        cancelled: false,
        submitSettled: true,
        turnStartedAt: Date.now() - 1_000,
        liveEngineBilling: null,
        liveSettleTask: null,
        liveExternalBilling: null,
      },
      hasEngineBillingAdmission: false,
    })

    const rtEvents = durableGroup.runtimeEvents ?? []
    const rtBytes = estimateJsonBytes(rtEvents)
    const groupBytes = estimateJsonBytes(durableGroup)
    assert.ok(rtEvents.length <= 20, `coalesced runtimeEvents count=${rtEvents.length}`)
    assert.ok(rtBytes <= DELEGATE_RUNTIME_EVENTS_MAX_BYTES, `runtimeEvents bytes=${rtBytes}`)
    assert.ok(
      groupBytes < 96 * 1024,
      `normal DurableAgentGroup compressed to ${groupBytes} bytes (<96 KB)`,
    )
    // Verify coalesced text delta kept full text without loss
    const textDeltaEvent = rtEvents.find(
      (e) =>
        (e.payload as { event?: { delta?: { type?: string } } })?.event?.delta?.type ===
        'text_delta',
    )
    assert.equal(
      (textDeltaEvent?.payload as { event?: { delta?: { text?: string } } })?.event?.delta?.text,
      fixture.rawOutput,
    )
    assert.ok(
      rtEvents.some((e) => (e.payload as { subtype?: string })?.subtype === 'bash_output_tail'),
      'tail preserved',
    )
    assert.ok(
      rtEvents.some((e) => (e.payload as { type?: string })?.type === 'assistant_error'),
      'error preserved',
    )
    // Ordinals strictly ascending
    for (let i = 1; i < rtEvents.length; i++) {
      assert.ok(rtEvents[i]!.ordinal > rtEvents[i - 1]!.ordinal)
    }
  })

  it('normal delegate hard-caps runtimeEvents (128 KB / 256 events) and transcript (200 KB) when tool outputs explode, logging warn', () => {
    const hugeEvents: DurableRuntimeEvent[] = [
      {
        ordinal: 0,
        observedAt: 1,
        source: 'ccb',
        payload: { type: 'system', subtype: 'init' },
      },
    ]
    const hugeTranscript: unknown[] = []
    for (let i = 1; i <= 400; i++) {
      hugeEvents.push({
        ordinal: i,
        observedAt: 1 + i,
        source: 'ccb',
        payload: {
          type: 'user',
          message: {
            role: 'user',
            content: [{ type: 'tool_result', tool_use_id: `t-${i}`, content: 'Z'.repeat(2_000) }],
          },
        },
      })
      hugeTranscript.push({
        kind: 'tool_result',
        blockId: `t-${i}`,
        toolName: 'Bash',
        output: 'Z'.repeat(2_000),
      })
    }
    hugeEvents.push({
      ordinal: 401,
      observedAt: 500,
      source: 'ccb',
      payload: { type: 'assistant_error', error: 'fatal tool failure' },
    })
    hugeEvents.push({
      ordinal: 402,
      observedAt: 501,
      source: 'ccb',
      payload: {
        type: 'system',
        subtype: 'bash_output_tail',
        tool_use_id: 't-last',
        tail: 'tail-keep',
      },
    })
    hugeTranscript.push({ kind: 'error', error: 'fatal tool failure' })
    hugeTranscript.push({
      kind: 'final',
      meta: { cost: 0, inputTokens: 1, outputTokens: 1, turn: 1 },
    })

    const warns: Array<{ msg: string; meta?: Record<string, unknown> }> = []
    const { durableGroup } = buildDurableDelegateGroup(makeHost(warns), makeDeps(), {
      input: {
        targetAgentId: 'coding-assistant',
        sourceAgent: 'main',
        goal: 'heavy run',
        depth: 0,
        streamProgress: true,
      } as RunDelegateInput,
      progressRunId: 'dlg-cap',
      progressTargetKey: 'agent:main:webchat:dm:ws-3',
      buffers: {
        durableTranscript: hugeTranscript,
        durableRuntimeEvents: hugeEvents,
        durableEngineBillings: [],
        durableGoalUsageRecords: [],
        getLastChildActivityAt: () => Date.now(),
        markChildActivity: () => {},
      },
      outcome: {
        output: 'done',
        error: '',
        timedOut: false,
        cancelled: false,
        submitSettled: true,
        turnStartedAt: Date.now() - 1_000,
        liveEngineBilling: null,
        liveSettleTask: null,
        liveExternalBilling: null,
      },
      hasEngineBillingAdmission: false,
    })

    const rtEvents = durableGroup.runtimeEvents ?? []
    assert.ok(rtEvents.length <= DELEGATE_RUNTIME_EVENTS_MAX_COUNT)
    assert.ok(estimateJsonBytes(rtEvents) <= DELEGATE_RUNTIME_EVENTS_MAX_BYTES)
    assert.ok(estimateJsonBytes(durableGroup.transcript) <= DELEGATE_TRANSCRIPT_MAX_BYTES)
    assert.ok(rtEvents.some((e) => (e.payload as { type?: string })?.type === 'assistant_error'))
    assert.ok(
      rtEvents.some((e) => (e.payload as { subtype?: string })?.subtype === 'bash_output_tail'),
    )
    assert.ok(
      (durableGroup.transcript ?? []).some((b: any) => b?.kind === 'final'),
      'critical final block retained in compacted transcript',
    )
    assert.ok(
      (durableGroup.transcript ?? []).some((b: any) => b?.kind === 'error'),
      'critical error block retained in compacted transcript',
    )
    assert.ok(warns.some((w) => w.msg === 'delegate runtimeEvents compacted'))
    assert.ok(warns.some((w) => w.msg === 'delegate transcript compacted'))
  })

  it('preserves small-scale runtimeEvents and transcript verbatim in exact order (no compaction, no warn)', async () => {
    const smallEvents: DurableRuntimeEvent[] = [
      {
        ordinal: 1,
        observedAt: 100,
        source: 'codex-jsonrpc',
        payload: { method: 'item/completed', params: { item: { id: '1', type: 'agentMessage' } } },
      },
      {
        ordinal: 2,
        observedAt: 101,
        source: 'ccb',
        payload: { type: 'system', subtype: 'bash_output_tail', tool_use_id: 'b1', tail: 'ok' },
      },
    ]
    const smallTranscript = [
      { kind: 'text', text: 'hello' },
      { kind: 'final', meta: { cost: 0, inputTokens: 1, outputTokens: 1, turn: 1 } },
    ]
    const buffered: Array<{ sessionKey: string; group: DurableAgentGroup }> = []
    const warns: Array<{ msg: string; meta?: Record<string, unknown> }> = []
    const host = {
      ...makeHost(warns),
      _delegateOwnerByRunId: new Map(),
      sessions: {
        bufferPendingAgentGroup: (sessionKey: string, group: DurableAgentGroup) => {
          buffered.push({ sessionKey, group })
          return true
        },
        deliverLateDelegateAgentGroup: () => true,
      },
    } as unknown as DelegateRuntimeHost

    const progressCtx: DelegateProgressContext = {
      progressRunId: 'dlg-small',
      emitProgressRunId: 'dlg-small',
      delegateOwnerLocator: {
        parentSessionId: 'ws-small',
        parentTurnKey: 'a'.repeat(64),
        turnIndex: 1,
      },
      emitProgress: () => {},
      streamProgress: true,
    }

    await emitAndBuildCompletedDelegateResult(host, makeDeps(), {
      input: {
        targetAgentId: 'coding-assistant',
        sourceAgent: 'main',
        goal: 'small task',
        depth: 0,
        streamProgress: true,
      } as RunDelegateInput,
      session: {
        model: 'claude-sonnet-4-6',
        runner: { engineId: 'ccb', model: 'claude-sonnet-4-6' },
        totalInputTokens: 1,
        totalOutputTokens: 1,
        totalCostUSD: 0,
      } as unknown as AgentSession,
      sessionKey: 'agent:coding-assistant:delegate:main:1',
      progressRouting: {
        target: {
          sessionKey: 'agent:main:webchat:dm:ws-small',
          channel: 'webchat',
          peerId: 'ws-small',
        },
        nested: false,
        ancestorAgentPath: [],
      },
      delegateParent: null,
      progressCtx,
      buffers: {
        durableTranscript: smallTranscript,
        durableRuntimeEvents: smallEvents,
        durableEngineBillings: [],
        durableGoalUsageRecords: [],
        getLastChildActivityAt: () => Date.now(),
        markChildActivity: () => {},
      } satisfies DelegateTurnBuffers,
      outcome: {
        output: 'hello',
        error: '',
        timedOut: false,
        cancelled: false,
        submitSettled: true,
        turnStartedAt: Date.now() - 10,
        liveEngineBilling: null,
        liveSettleTask: null,
        liveExternalBilling: null,
      },
      hasEngineBillingAdmission: false,
    })

    assert.equal(buffered.length, 1)
    assert.deepEqual(buffered[0]!.group.runtimeEvents, smallEvents)
    assert.deepEqual(buffered[0]!.group.transcript, smallTranscript)
    assert.equal(warns.length, 0)
  })

  it('governDelegateRuntimeEvents & governDelegateTranscript handle edge cases cleanly', () => {
    const emptyRt = governDelegateRuntimeEvents([], { streamProgress: true })
    assert.deepEqual(emptyRt.events, [])
    assert.equal(emptyRt.compacted, false)

    const emptyTr = governDelegateTranscript([], { streamProgress: false, isRoundtable: true })
    assert.deepEqual(emptyTr.transcript, [])
    assert.equal(emptyTr.compacted, false)
  })
})
