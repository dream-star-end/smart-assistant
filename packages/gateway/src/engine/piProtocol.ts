/**
 * Pi coding agent RPC event translation and turn settlement (`gateway-engines`, L2).
 */
import {
  type CallTokenUsageSnapshot,
  type OutboundContentBlock,
  TOOL_FAILED_EMPTY_SENTINEL,
} from '@openclaude/protocol'
import { type ClassifiedErrorCode, classifyRunError } from '../errorClassify.js'
import type { EngineExternalBillingEvent, TurnToolEntry } from './engineEvents.js'
import {
  EMPTY_PI_SIGNALS,
  type PiTurnContext,
  type PiTurnSettlementHost,
  type PiUsageTotals,
  addUsage,
  asText,
  classifyPiUnavailable,
  clearPiAbortTimer,
  clearPiStreamStallTimer,
  emptyUsage,
  isPiStaleResumeError,
  parsePiUsage,
  recordOf,
  renderPiToolResult,
  safeCount,
  toTurnTokenUsageSnapshot,
  usageKey,
} from './piHelpers.js'

const REQUEST_ID_RE = /^[0-9a-f]{32}$/

function beginAssistantMessage(ctx: PiTurnContext): void {
  ctx.messageSeq += 1
  ctx.errorDetail = null
  ctx.inAutoRetryBackoff = false
  ctx.awaitingModelStream = true
  ctx.streamChunkSeenInMessage = false
  ctx.currentMessageToolIds.clear()
  ctx.streamedTextByIndex.clear()
  ctx.streamedThinkingByIndex.clear()
  ctx.toolIdByContentIndex.clear()
  ctx.currentCallTargetIds.clear()
  ctx.currentMessageUsage = emptyUsage()
  ctx.lastEmittedCallUsageKey = ''
}

const UNEXECUTED_TOOL_DISCARDED_NOTICE = '流式输出中断，未执行该工具调用'

function discardUnexecutedCurrentMessageTools(
  ctx: PiTurnContext,
  reason = UNEXECUTED_TOOL_DISCARDED_NOTICE,
): void {
  for (const id of ctx.currentMessageToolIds) {
    if (ctx.executingToolIds.has(id)) continue
    ctx.pendingToolIds.delete(id)
    const rec = ctx.tools.get(id)
    if (rec && !rec.entry.completed) {
      ctx.tools.delete(id)
      // Close already-streamed live tool_use cards on connected clients and
      // liveUnits projection so they stop spinning during auto-retry or abort,
      // while removing the unexecuted draft from the final durable tape.
      ctx.params.onEvent({
        kind: 'block',
        block: {
          kind: 'tool_result',
          toolUseBlockId: id,
          toolName: rec.entry.toolName,
          isError: true,
          output: reason,
          preview: reason,
        },
      })
    }
  }
  ctx.currentMessageToolIds.clear()
}

function ensureAssistantMessageStarted(ctx: PiTurnContext): void {
  if (ctx.messageSeq === 0) beginAssistantMessage(ctx)
}

function appendText(ctx: PiTurnContext, text: string): void {
  if (!text) return
  ctx.modelProgress.markContentOrTool()
  ctx.lastWasThinking = false
  if (!ctx.lastWasText) {
    ctx.assistantSegments.push({
      index: ctx.assistantSegments.length,
      text: '',
      ts: Date.now(),
      eventOrdinal: ctx.params.nextDurableEventOrdinal?.(),
    })
  }
  ctx.lastWasText = true
  ctx.assistantText += text
  const segment = ctx.assistantSegments.at(-1)!
  segment.text += text
  const messageIdBase = ctx.params.assistantMessageId
  const messageId = messageIdBase ? `${messageIdBase}-s${segment.index}` : undefined
  if (messageId) ctx.currentCallTargetIds.add(messageId)
  ctx.params.onEvent({
    kind: 'block',
    block: { kind: 'text', text, ...(messageId ? { messageId } : {}) },
  })
}

function appendThinking(ctx: PiTurnContext, text: string): void {
  if (!text) return
  ctx.modelProgress.markThinkingStart()
  ctx.lastWasText = false
  if (!ctx.lastWasThinking) {
    ctx.thinkingSegments.push({
      index: ctx.thinkingSegments.length,
      text: '',
      ts: Date.now(),
      eventOrdinal: ctx.params.nextDurableEventOrdinal?.(),
    })
  }
  ctx.lastWasThinking = true
  ctx.thinkingText += text
  const segment = ctx.thinkingSegments.at(-1)!
  segment.text += text
  const messageIdBase = ctx.params.thinkingMessageId
  const messageId = messageIdBase ? `${messageIdBase}-s${segment.index}` : undefined
  if (messageId) ctx.currentCallTargetIds.add(messageId)
  ctx.params.onEvent({
    kind: 'block',
    block: { kind: 'thinking', text, ...(messageId ? { messageId } : {}) },
  })
}

function emitUsageUpdates(ctx: PiTurnContext): void {
  const turnUsage = addUsage(ctx.completedUsage, ctx.currentMessageUsage)
  const tKey = usageKey(turnUsage)
  if (turnUsage.totalTokens > 0 && tKey !== ctx.lastEmittedTurnUsageKey) {
    ctx.lastEmittedTurnUsageKey = tKey
    ctx.params.onEvent({ kind: 'usage', usage: toTurnTokenUsageSnapshot(turnUsage) })
  }
  const msgUsage = ctx.currentMessageUsage
  const cKey = usageKey(msgUsage)
  if (msgUsage.totalTokens > 0 && cKey !== ctx.lastEmittedCallUsageKey) {
    ctx.lastEmittedCallUsageKey = cKey
    const callId = `pi-call-${ctx.turnSeq}-${ctx.messageSeq || 1}`
    const targetIds =
      ctx.currentCallTargetIds.size > 0
        ? [...ctx.currentCallTargetIds]
        : [
            ctx.params.assistantMessageId
              ? `${ctx.params.assistantMessageId}-s${Math.max(0, ctx.assistantSegments.length - 1)}`
              : callId,
          ]
    const call: CallTokenUsageSnapshot = {
      callId,
      targetIds,
      usage: toTurnTokenUsageSnapshot(msgUsage),
    }
    ctx.params.onEvent({ kind: 'call_usage', call })
  }
}

function registerStreamingTool(ctx: PiTurnContext, id: string, toolName: string): void {
  ctx.modelProgress.markContentOrTool()
  ctx.lastWasText = false
  ctx.lastWasThinking = false
  ctx.currentCallTargetIds.add(id)
  if (ctx.tools.has(id)) return
  const now = Date.now()
  const entry: TurnToolEntry = {
    toolUseId: id,
    blockId: id,
    toolName,
    inputJson: {},
    inputPreview: '',
    partialInputJson: '',
    output: '',
    completed: false,
    isError: false,
    durationMs: 0,
    ts: now,
    arrivedAt: now,
    eventOrdinal: ctx.params.nextDurableEventOrdinal?.(),
  }
  ctx.tools.set(id, { entry, startedAt: now, detectedEmitted: false })
  ctx.currentMessageToolIds.add(id)
  ctx.params.toolUseIdToName.set(id, toolName)
  ctx.params.onEvent({
    kind: 'block',
    block: { kind: 'tool_use', blockId: id, toolName, inputPreview: '', partial: true },
  })
}

function appendToolInputDelta(ctx: PiTurnContext, id: string, delta: string): void {
  const rec = ctx.tools.get(id)
  if (!rec) return
  const prev = rec.entry.partialInputJson ?? ''
  const offsetBefore = prev.length
  const next = prev + delta
  rec.entry.partialInputJson = next
  rec.entry.inputPreview = next.slice(0, 400)
  const block: OutboundContentBlock = {
    kind: 'tool_use',
    blockId: id,
    toolName: rec.entry.toolName,
    inputPreview: rec.entry.inputPreview,
    partialJsonDelta: delta,
    partialJsonOffset: offsetBefore,
    partial: true,
  }
  ctx.params.onEvent({ kind: 'block', block })
}

function finalizeToolCall(
  ctx: PiTurnContext,
  id: string,
  toolName: string,
  rawArgs: unknown,
): void {
  if (!ctx.tools.has(id)) registerStreamingTool(ctx, id, toolName)
  const rec = ctx.tools.get(id)!
  ctx.pendingToolIds.add(id)
  rec.entry.toolName = toolName
  ctx.params.toolUseIdToName.set(id, toolName)

  let inputJson: unknown = rawArgs
  if (inputJson === undefined) {
    const partial = rec.entry.partialInputJson?.trim()
    if (partial) {
      try {
        inputJson = JSON.parse(partial)
      } catch {
        inputJson = {}
      }
    } else {
      inputJson = {}
    }
  }
  rec.entry.inputJson = structuredClone(inputJson)
  rec.entry.inputPreview = asText(inputJson).slice(0, 500)

  ctx.params.onEvent({
    kind: 'block',
    block: {
      kind: 'tool_use',
      blockId: id,
      toolName,
      inputJson: structuredClone(inputJson),
      inputPreview: rec.entry.inputPreview,
      partial: false,
    },
  })
  if (!rec.detectedEmitted) {
    rec.detectedEmitted = true
    ctx.params.onEvent({
      kind: 'tool_use_detected',
      tool: {
        name: toolName,
        id,
        input: recordOf(inputJson) ? (structuredClone(inputJson) as Record<string, unknown>) : {},
      },
    })
  }
}

function handleMessageUpdate(ctx: PiTurnContext, record: Record<string, unknown>): void {
  ensureAssistantMessageStarted(ctx)
  const ev = recordOf(record.assistantMessageEvent)
  if (ev) {
    const evType = typeof ev.type === 'string' ? ev.type : ''
    const contentIndex = safeCount(ev.contentIndex)
    if (
      evType === 'text_start' ||
      evType === 'text_delta' ||
      evType === 'text_end' ||
      evType === 'thinking_start' ||
      evType === 'thinking_delta' ||
      evType === 'thinking_end' ||
      evType === 'toolcall_start' ||
      evType === 'toolcall_delta' ||
      evType === 'toolcall_end'
    ) {
      ctx.awaitingModelStream = true
      ctx.streamChunkSeenInMessage = true
    }
    switch (evType) {
      case 'text_start':
        ctx.streamedTextByIndex.set(contentIndex, '')
        ctx.modelProgress.markContentOrTool()
        break
      case 'text_delta': {
        const delta = typeof ev.delta === 'string' ? ev.delta : ''
        if (delta) {
          ctx.streamedTextByIndex.set(
            contentIndex,
            (ctx.streamedTextByIndex.get(contentIndex) ?? '') + delta,
          )
          appendText(ctx, delta)
        }
        break
      }
      case 'text_end': {
        const full = typeof ev.content === 'string' ? ev.content : ''
        const prev = ctx.streamedTextByIndex.get(contentIndex) ?? ''
        if (full.length > prev.length) {
          const suffix = full.startsWith(prev) ? full.slice(prev.length) : prev ? '' : full
          if (suffix) {
            ctx.streamedTextByIndex.set(contentIndex, prev + suffix)
            appendText(ctx, suffix)
          }
        }
        break
      }
      case 'thinking_start':
        ctx.streamedThinkingByIndex.set(contentIndex, '')
        ctx.modelProgress.markThinkingStart()
        break
      case 'thinking_delta': {
        const delta = typeof ev.delta === 'string' ? ev.delta : ''
        if (delta) {
          ctx.streamedThinkingByIndex.set(
            contentIndex,
            (ctx.streamedThinkingByIndex.get(contentIndex) ?? '') + delta,
          )
          appendThinking(ctx, delta)
        }
        break
      }
      case 'thinking_end': {
        const full = typeof ev.content === 'string' ? ev.content : ''
        const prev = ctx.streamedThinkingByIndex.get(contentIndex) ?? ''
        if (full.length > prev.length) {
          const suffix = full.startsWith(prev) ? full.slice(prev.length) : prev ? '' : full
          if (suffix) {
            ctx.streamedThinkingByIndex.set(contentIndex, prev + suffix)
            appendThinking(ctx, suffix)
          }
        }
        ctx.modelProgress.markThinkingStop()
        break
      }
      case 'toolcall_start': {
        const id =
          typeof ev.id === 'string' && ev.id.trim()
            ? ev.id.trim()
            : `pi-tool-${ctx.turnSeq}-${ctx.messageSeq}-${contentIndex}`
        const toolName =
          typeof ev.toolName === 'string' && ev.toolName.trim() ? ev.toolName.trim() : 'tool'
        ctx.toolIdByContentIndex.set(contentIndex, id)
        registerStreamingTool(ctx, id, toolName)
        break
      }
      case 'toolcall_delta': {
        const delta = typeof ev.delta === 'string' ? ev.delta : ''
        const id = ctx.toolIdByContentIndex.get(contentIndex)
        if (id && delta) appendToolInputDelta(ctx, id, delta)
        break
      }
      case 'toolcall_end': {
        const tc = recordOf(ev.toolCall)
        const id =
          (typeof tc?.id === 'string' && tc.id.trim()) ||
          ctx.toolIdByContentIndex.get(contentIndex) ||
          `pi-tool-${ctx.turnSeq}-${ctx.messageSeq}-${contentIndex}`
        const toolName =
          (typeof tc?.name === 'string' && tc.name.trim()) ||
          ctx.tools.get(id)?.entry.toolName ||
          'tool'
        ctx.toolIdByContentIndex.set(contentIndex, id)
        finalizeToolCall(ctx, id, toolName, tc?.arguments)
        break
      }
      case 'error': {
        const errObj = recordOf(ev.error)
        const reason = typeof ev.reason === 'string' ? ev.reason.trim() : ''
        const errStopReason = typeof errObj?.stopReason === 'string' ? errObj.stopReason.trim() : ''
        if (reason === 'aborted' || errStopReason === 'aborted') {
          if (!ctx.streamStallDetail) {
            ctx.interrupted = true
          }
          break
        }
        ctx.errorDetail =
          (typeof errObj?.errorMessage === 'string' && errObj.errorMessage.trim()) ||
          (typeof ev.error === 'string' && ev.error.trim()) ||
          reason ||
          'Pi stream error'
        break
      }
      default:
        break
    }
  }
  if (record.usage) {
    const parsed = parsePiUsage(record.usage)
    if (parsed.totalTokens > 0) {
      ctx.currentMessageUsage = parsed
      emitUsageUpdates(ctx)
    }
  }
}

function handleToolExecutionStart(ctx: PiTurnContext, record: Record<string, unknown>): void {
  const id =
    typeof record.toolCallId === 'string' && record.toolCallId.trim()
      ? record.toolCallId.trim()
      : ''
  if (!id) return
  ctx.executingToolIds.add(id)
  ctx.pendingToolIds.add(id)
  ctx.awaitingModelStream = false
  ctx.streamChunkSeenInMessage = false
  const toolName =
    typeof record.toolName === 'string' && record.toolName.trim() ? record.toolName.trim() : 'tool'
  const existing = ctx.tools.get(id)
  if (!existing) {
    finalizeToolCall(ctx, id, toolName, record.args ?? {})
  } else {
    existing.startedAt = Date.now()
    if (!existing.detectedEmitted) {
      finalizeToolCall(ctx, id, toolName, record.args ?? existing.entry.inputJson)
    }
  }
}

function handleToolExecutionEnd(ctx: PiTurnContext, record: Record<string, unknown>): void {
  const id =
    typeof record.toolCallId === 'string' && record.toolCallId.trim()
      ? record.toolCallId.trim()
      : ''
  if (!id) return
  ctx.executingToolIds.add(id)
  ctx.pendingToolIds.add(id)
  ctx.awaitingModelStream = false
  ctx.streamChunkSeenInMessage = false
  const toolName =
    typeof record.toolName === 'string' && record.toolName.trim() ? record.toolName.trim() : 'tool'
  if (!ctx.tools.has(id)) finalizeToolCall(ctx, id, toolName, {})
  const rec = ctx.tools.get(id)!
  const isError = record.isError === true
  const rawOutput = renderPiToolResult(record.result)
  const output = isError ? rawOutput || TOOL_FAILED_EMPTY_SENTINEL : rawOutput
  const now = Date.now()
  const durationMs =
    typeof record.durationMs === 'number' &&
    Number.isFinite(record.durationMs) &&
    record.durationMs >= 0
      ? Math.floor(record.durationMs)
      : Math.max(0, now - rec.startedAt)

  rec.entry.output = output
  rec.entry.outputJson = record.result !== undefined ? structuredClone(record.result) : undefined
  rec.entry.isError = isError
  rec.entry.completed = true
  rec.entry.durationMs = durationMs
  rec.entry.ts = now
  ctx.executingToolIds.delete(id)
  ctx.pendingToolIds.delete(id)
  if (ctx.executingToolIds.size === 0 && !ctx.inCompaction && !ctx.inAutoRetryBackoff) {
    ctx.awaitingModelStream = true
    ctx.streamChunkSeenInMessage = false
  }

  ctx.params.onEvent({
    kind: 'block',
    block: {
      kind: 'tool_result',
      toolUseBlockId: id,
      toolName: rec.entry.toolName,
      isError,
      output,
      ...(record.result !== undefined ? { outputJson: structuredClone(record.result) } : {}),
      preview: output.slice(0, 500),
    },
  })
  ctx.params.onEvent({
    kind: 'tool_result_detected',
    result: {
      toolUseId: id,
      toolName: rec.entry.toolName,
      preview: output.slice(0, 500),
      isError,
      durationMs,
      inputPreview: rec.entry.inputPreview,
      ...(isError ? { terminationReason: 'tool_error' as const } : {}),
    },
  })
}

function handleMessageEnd(ctx: PiTurnContext, record: Record<string, unknown>): void {
  const msg = recordOf(record.message)
  if (!msg || msg.role !== 'assistant') return
  ensureAssistantMessageStarted(ctx)

  if (Array.isArray(msg.content)) {
    msg.content.forEach((rawBlock, idx) => {
      const block = recordOf(rawBlock)
      if (!block) return
      if (block.type === 'text' && typeof block.text === 'string') {
        const prev = ctx.streamedTextByIndex.get(idx) ?? ''
        if (block.text.length > prev.length) {
          const suffix = block.text.startsWith(prev)
            ? block.text.slice(prev.length)
            : prev
              ? ''
              : block.text
          if (suffix) {
            ctx.streamedTextByIndex.set(idx, prev + suffix)
            appendText(ctx, suffix)
          }
        }
      } else if (block.type === 'thinking' && typeof block.thinking === 'string') {
        const prev = ctx.streamedThinkingByIndex.get(idx) ?? ''
        if (block.thinking.length > prev.length) {
          const suffix = block.thinking.startsWith(prev)
            ? block.thinking.slice(prev.length)
            : prev
              ? ''
              : block.thinking
          if (suffix) {
            ctx.streamedThinkingByIndex.set(idx, prev + suffix)
            appendThinking(ctx, suffix)
          }
        }
      } else if (block.type === 'toolCall' && typeof block.id === 'string') {
        const id = block.id.trim()
        if (id && !ctx.tools.get(id)?.detectedEmitted) {
          const name =
            typeof block.name === 'string' && block.name.trim() ? block.name.trim() : 'tool'
          finalizeToolCall(ctx, id, name, block.arguments ?? {})
        }
      }
    })
  }

  const msgUsage = parsePiUsage(msg.usage)
  if (msgUsage.totalTokens > 0) {
    ctx.currentMessageUsage = msgUsage
    emitUsageUpdates(ctx)
  }
  ctx.completedUsage = addUsage(ctx.completedUsage, ctx.currentMessageUsage)
  ctx.currentMessageUsage = emptyUsage()

  ctx.awaitingModelStream = false
  ctx.streamChunkSeenInMessage = false
  const stopReason = typeof msg.stopReason === 'string' ? msg.stopReason.trim() : ''
  if (stopReason) {
    ctx.stopReason = stopReason
  }
  const errMsg = typeof msg.errorMessage === 'string' ? msg.errorMessage.trim() : ''
  if (stopReason === 'aborted') {
    // Pi attaches `errorMessage: "This operation was aborted"` alongside `stopReason: "aborted"`.
    // Check aborted before `errMsg` so user/system aborts are never misclassified as engine errors,
    // while keeping watchdog-initiated stream-stall aborts classified as upstream_timeout.
    if (!ctx.streamStallDetail) {
      ctx.interrupted = true
    }
    discardUnexecutedCurrentMessageTools(ctx)
  } else if (stopReason === 'error' || errMsg) {
    ctx.errorDetail = errMsg || 'Pi assistant message returned error'
    discardUnexecutedCurrentMessageTools(ctx)
  } else if (stopReason) {
    // A subsequent clean assistant message (e.g. after Pi auto-retry) supersedes
    // any earlier transient step error so agent_settled resolves as success.
    ctx.errorDetail = null
  }
}

function emitExternalBillingForTurn(
  ctx: PiTurnContext,
  isError: boolean,
  unavail: 'auth' | 'quota' | null,
  usage: PiUsageTotals,
  host: PiTurnSettlementHost,
): void {
  const requestId = ctx.params.requestId
  if (!requestId || !REQUEST_ID_RE.test(requestId)) return
  const status: EngineExternalBillingEvent['status'] = unavail
    ? 'unavailable'
    : isError
      ? 'error'
      : 'success'
  const terminalCode: EngineExternalBillingEvent['terminalCode'] = !isError
    ? undefined
    : ctx.interrupted
      ? 'USER_CANCELLED'
      : unavail === 'auth'
        ? 'AUTH_UNAVAILABLE'
        : unavail === 'quota'
          ? 'QUOTA_UNAVAILABLE'
          : 'ENGINE_ERROR'
  host.emitExternalBilling({
    requestId,
    engine: 'pi',
    status,
    durationMs: Math.max(0, Date.now() - ctx.startedAt),
    ...(usage.totalTokens > 0
      ? {
          usage: {
            input_tokens: usage.inputTokens,
            output_tokens: usage.outputTokens,
            cache_read_input_tokens: usage.cacheReadTokens,
            cache_creation_input_tokens: usage.cacheCreationTokens,
          },
        }
      : {}),
    ...(terminalCode ? { terminalCode } : {}),
  })
}

export function finishPiTurnSuccess(ctx: PiTurnContext, host: PiTurnSettlementHost): void {
  if (ctx.terminal) return
  clearPiAbortTimer(ctx)
  clearPiStreamStallTimer(ctx)
  ctx.modelProgress.finalize()
  ctx.terminal = true
  host.clearActiveIf(ctx)

  const usage = addUsage(ctx.completedUsage, ctx.currentMessageUsage)
  ctx.params.sessionTotals.turns += 1
  ctx.params.sessionTotals.totalCostUSD += usage.cost

  emitExternalBillingForTurn(ctx, false, null, usage, host)
  ctx.params.onEvent({
    kind: 'final',
    meta: {
      cost: usage.cost,
      inputTokens: usage.inputTokens,
      outputTokens: usage.outputTokens,
      cacheReadTokens: usage.cacheReadTokens,
      cacheCreationTokens: usage.cacheCreationTokens,
      totalTokens: usage.totalTokens,
      totalCost: ctx.params.sessionTotals.totalCostUSD,
      turn: ctx.params.sessionTotals.turns,
      ...(ctx.stopReason ? { stopReason: ctx.stopReason } : {}),
    },
  })
  ctx.resolveSummary({
    usage: {
      cost: usage.cost,
      inputTokens: usage.inputTokens,
      outputTokens: usage.outputTokens,
      cacheReadTokens: usage.cacheReadTokens,
      cacheCreationTokens: usage.cacheCreationTokens,
      totalTokens: usage.totalTokens,
    },
    assistantText: ctx.assistantText,
    thinkingText: ctx.thinkingText,
    assistantSegments: ctx.assistantSegments.map((s) => ({ ...s })),
    thinkingSegments: ctx.thinkingSegments.map((s) => ({ ...s })),
    tools: [...ctx.tools.values()].map(({ entry }) => ({ ...entry })),
    runtimeEvents: [],
    stopReason: ctx.stopReason ?? 'stop',
    numTurns: Math.max(1, ctx.numTurns),
    isError: false,
    staleResumeId: false,
    phantomSignals: { ...EMPTY_PI_SIGNALS },
  })
}

export function finishPiTurnError(
  ctx: PiTurnContext,
  detail: string,
  host: PiTurnSettlementHost,
): void {
  if (ctx.terminal) return
  clearPiAbortTimer(ctx)
  clearPiStreamStallTimer(ctx)
  discardUnexecutedCurrentMessageTools(ctx)
  ctx.modelProgress.finalize()
  ctx.terminal = true
  ctx.errorDetail = detail
  host.clearActiveIf(ctx)

  const usage = addUsage(ctx.completedUsage, ctx.currentMessageUsage)
  ctx.params.sessionTotals.turns += 1
  ctx.params.sessionTotals.totalCostUSD += usage.cost
  const unavail = ctx.interrupted ? null : classifyPiUnavailable(detail)
  const errorClass: ClassifiedErrorCode =
    ctx.errorClassOverride ??
    (unavail === 'auth'
      ? 'auth_error'
      : unavail === 'quota'
        ? 'rate_limited'
        : classifyRunError(detail).code)
  const errorKind: 'auth' | 'model_authority' | 'other' =
    ctx.errorKindOverride ?? (unavail === 'auth' ? 'auth' : 'other')

  emitExternalBillingForTurn(ctx, true, unavail, usage, host)
  ctx.params.onEvent({
    kind: 'error',
    error: detail,
    ...(errorClass !== 'unknown' ? { errorClass } : {}),
  })
  ctx.resolveSummary({
    usage: {
      cost: usage.cost,
      inputTokens: usage.inputTokens,
      outputTokens: usage.outputTokens,
      cacheReadTokens: usage.cacheReadTokens,
      cacheCreationTokens: usage.cacheCreationTokens,
      totalTokens: usage.totalTokens,
    },
    assistantText: ctx.assistantText,
    thinkingText: ctx.thinkingText,
    assistantSegments: ctx.assistantSegments.map((s) => ({ ...s })),
    thinkingSegments: ctx.thinkingSegments.map((s) => ({ ...s })),
    tools: [...ctx.tools.values()].map(({ entry }) => ({ ...entry })),
    runtimeEvents: [],
    stopReason: ctx.interrupted ? 'interrupted' : 'error',
    numTurns: Math.max(1, ctx.numTurns),
    isError: true,
    errorKind,
    ...(errorClass !== 'unknown' ? { errorClass } : {}),
    errorDetail: detail,
    staleResumeId: Boolean(!ctx.interrupted && isPiStaleResumeError(detail)),
    phantomSignals: { ...EMPTY_PI_SIGNALS },
  })
}

function dispatchPiSessionEvent(
  ctx: PiTurnContext,
  type: string,
  record: Record<string, unknown>,
  host: PiTurnSettlementHost,
): void {
  switch (type) {
    case 'turn_start':
      ctx.inAutoRetryBackoff = false
      if (ctx.executingToolIds.size === 0 && !ctx.inCompaction) {
        ctx.awaitingModelStream = true
        ctx.streamChunkSeenInMessage = false
      }
      return
    case 'message_start':
      if (recordOf(record.message)?.role === 'assistant') beginAssistantMessage(ctx)
      return
    case 'message_update':
      handleMessageUpdate(ctx, record)
      return
    case 'message_end':
      handleMessageEnd(ctx, record)
      return
    case 'tool_execution_start':
      handleToolExecutionStart(ctx, record)
      return
    case 'tool_execution_update':
      return
    case 'tool_execution_end':
      handleToolExecutionEnd(ctx, record)
      return
    case 'turn_end':
      ctx.numTurns += 1
      return
    case 'compaction_start':
      ctx.inCompaction = true
      ctx.awaitingModelStream = false
      ctx.streamChunkSeenInMessage = false
      ctx.params.onEvent({ kind: 'turn_status', status: 'compacting' })
      return
    case 'compaction_end':
      ctx.inCompaction = false
      ctx.params.onEvent({ kind: 'turn_status', status: null })
      return
    case 'auto_retry_start': {
      ctx.inAutoRetryBackoff = true
      ctx.awaitingModelStream = false
      ctx.streamChunkSeenInMessage = false
      ctx.lastWasText = false
      ctx.lastWasThinking = false
      discardUnexecutedCurrentMessageTools(ctx)
      const attempt = safeCount(record.attempt) || 1
      const max = safeCount(record.maxAttempts) || attempt
      const delayMs = safeCount(record.delayMs)
      ctx.params.onEvent({
        kind: 'turn_status',
        status: {
          status: 'retrying',
          retry: { attempt, max, delayMs, retryAt: Date.now() + delayMs },
        },
      })
      return
    }
    case 'auto_retry_end':
      ctx.inAutoRetryBackoff = false
      ctx.params.onEvent({ kind: 'turn_status', status: null })
      if (record.success === true) {
        ctx.errorDetail = null
      } else if (record.success === false) {
        const finalErr =
          typeof record.finalError === 'string' && record.finalError.trim()
            ? record.finalError.trim()
            : ''
        ctx.errorDetail = finalErr || ctx.errorDetail || 'Pi auto-retry failed'
      }
      return
    case 'agent_end':
      ctx.sawAgentEnd = true
      ctx.awaitingModelStream = false
      ctx.streamChunkSeenInMessage = false
      return
    case 'agent_settled':
      if (ctx.streamStallDetail && !ctx.interrupted) {
        finishPiTurnError(ctx, ctx.streamStallDetail, host)
        return
      }
      if (record.aborted === true) {
        ctx.interrupted = true
        ctx.stopReason = 'interrupted'
      }
      if (ctx.interrupted) {
        finishPiTurnError(
          ctx,
          ctx.interruptReason === 'user' ? 'Pi turn cancelled' : 'Pi turn interrupted by system',
          host,
        )
      } else if (ctx.errorDetail) {
        finishPiTurnError(ctx, ctx.errorDetail, host)
      } else {
        finishPiTurnSuccess(ctx, host)
      }
      return
    default:
      return
  }
}

export function handlePiSessionEvent(
  ctx: PiTurnContext,
  type: string,
  record: Record<string, unknown>,
  host: PiTurnSettlementHost,
): void {
  dispatchPiSessionEvent(ctx, type, record, host)
  if (!ctx.terminal) {
    host.syncStreamWatchdog?.(ctx)
  }
}
