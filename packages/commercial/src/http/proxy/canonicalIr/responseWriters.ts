import { randomUUID } from 'node:crypto'
import { CanonicalProtocolError } from './decoders.js'
import type {
  CanonicalContentPart,
  CanonicalResponse,
  CanonicalStopReason,
  CanonicalStreamEvent,
  CanonicalUsage,
  ExternalProtocol,
} from './types.js'

type Obj = Record<string, unknown>

function emptyUsage(): CanonicalUsage {
  return {
    inputTokens: 0,
    outputTokens: 0,
    cacheReadTokens: 0,
    cacheWriteTokens: 0,
    thoughtsTokens: 0,
  }
}

function mergeUsage(target: CanonicalUsage, partial: Partial<CanonicalUsage> | undefined): void {
  if (!partial) return
  if (partial.inputTokens !== undefined) target.inputTokens = partial.inputTokens
  if (partial.outputTokens !== undefined) target.outputTokens = partial.outputTokens
  if (partial.cacheReadTokens !== undefined) target.cacheReadTokens = partial.cacheReadTokens
  if (partial.cacheWriteTokens !== undefined) target.cacheWriteTokens = partial.cacheWriteTokens
  if (partial.thoughtsTokens !== undefined) target.thoughtsTokens = partial.thoughtsTokens
}

function parseToolArgsJson(raw: string): Record<string, unknown> {
  const trimmed = raw.trim()
  if (!trimmed) return {}
  try {
    const parsed: unknown = JSON.parse(trimmed)
    if (parsed !== null && typeof parsed === 'object' && !Array.isArray(parsed)) {
      return parsed as Record<string, unknown>
    }
    return { value: parsed }
  } catch {
    return { _raw: raw }
  }
}

function openAiChatUsageObject(usage: CanonicalUsage): Obj {
  const promptTokens = usage.inputTokens + usage.cacheReadTokens + usage.cacheWriteTokens
  const completionTokens = usage.outputTokens
  const out: Obj = {
    prompt_tokens: promptTokens,
    completion_tokens: completionTokens,
    total_tokens: promptTokens + completionTokens,
  }
  if (usage.cacheReadTokens > 0) {
    out.prompt_tokens_details = { cached_tokens: usage.cacheReadTokens }
  }
  if (usage.thoughtsTokens > 0) {
    out.completion_tokens_details = { reasoning_tokens: usage.thoughtsTokens }
  }
  return out
}

function openAiResponsesUsageObject(usage: CanonicalUsage): Obj {
  const inputTokens = usage.inputTokens + usage.cacheReadTokens + usage.cacheWriteTokens
  const outputTokens = usage.outputTokens
  return {
    input_tokens: inputTokens,
    output_tokens: outputTokens,
    total_tokens: inputTokens + outputTokens,
    input_tokens_details: {
      cached_tokens: usage.cacheReadTokens,
      ...(usage.cacheWriteTokens > 0 ? { cache_write_tokens: usage.cacheWriteTokens } : {}),
    },
    output_tokens_details: {
      reasoning_tokens: usage.thoughtsTokens,
    },
  }
}

function anthropicUsageObject(usage: CanonicalUsage): Obj {
  return {
    input_tokens: usage.inputTokens,
    output_tokens: usage.outputTokens,
    cache_read_input_tokens: usage.cacheReadTokens,
    cache_creation_input_tokens: usage.cacheWriteTokens,
  }
}

function geminiUsageObject(usage: CanonicalUsage): Obj {
  const promptTokenCount = usage.inputTokens + usage.cacheReadTokens + usage.cacheWriteTokens
  const candidatesTokenCount = Math.max(0, usage.outputTokens - usage.thoughtsTokens)
  const out: Obj = {
    promptTokenCount,
    candidatesTokenCount,
    totalTokenCount: promptTokenCount + usage.outputTokens,
  }
  if (usage.thoughtsTokens > 0) {
    out.thoughtsTokenCount = usage.thoughtsTokens
  }
  if (usage.cacheReadTokens > 0) {
    out.cachedContentTokenCount = usage.cacheReadTokens
  }
  return out
}

function toOpenAiChatFinishReason(stopReason: CanonicalStopReason): string {
  switch (stopReason) {
    case 'length':
      return 'length'
    case 'tool_use':
      return 'tool_calls'
    case 'content_filter':
      return 'content_filter'
    default:
      return 'stop'
  }
}

function toAnthropicStopReason(stopReason: CanonicalStopReason): string {
  switch (stopReason) {
    case 'length':
      return 'max_tokens'
    case 'tool_use':
      return 'tool_use'
    case 'content_filter':
      return 'refusal'
    default:
      return 'end_turn'
  }
}

function toGeminiFinishReason(stopReason: CanonicalStopReason): string {
  switch (stopReason) {
    case 'length':
      return 'MAX_TOKENS'
    case 'content_filter':
      return 'SAFETY'
    default:
      return 'STOP'
  }
}

// ---------------------------------------------------------------------------
// Stream Aggregator (supports non-streaming over streaming upstreams)
// ---------------------------------------------------------------------------

export async function aggregateCanonicalStream(
  events: AsyncIterable<CanonicalStreamEvent>,
  fallbackModel: string,
): Promise<CanonicalResponse> {
  let id = `resp_${randomUUID().replaceAll('-', '')}`
  let model = fallbackModel
  let stopReason: CanonicalStopReason = 'stop'
  const usage = emptyUsage()
  const content: CanonicalContentPart[] = []

  interface PendingTool {
    index: number
    id: string
    name: string
    args: string
    thoughtSignature?: string
    flushed: boolean
  }

  const pendingTools = new Map<number, PendingTool>()
  let currentThinking: { type: 'thinking'; text: string; signature?: string } | null = null
  let currentText: { type: 'text'; text: string } | null = null

  const flushTextAndThinking = (): void => {
    currentThinking = null
    currentText = null
  }

  const finalizeTool = (tool: PendingTool): void => {
    if (tool.flushed) return
    tool.flushed = true
    content.push({
      type: 'tool_use',
      id: tool.id,
      name: tool.name,
      input: parseToolArgsJson(tool.args),
      ...(tool.thoughtSignature ? { thoughtSignature: tool.thoughtSignature } : {}),
    })
  }

  for await (const event of events) {
    switch (event.type) {
      case 'message_start':
        if (event.id) id = event.id
        if (event.model) model = event.model
        break
      case 'thinking_delta':
        currentText = null
        if (!currentThinking) {
          currentThinking = { type: 'thinking', text: event.text }
          content.push(currentThinking)
        } else {
          currentThinking.text += event.text
        }
        break
      case 'thinking_signature':
        if (currentThinking) {
          currentThinking.signature = (currentThinking.signature ?? '') + event.signature
        } else {
          // Attach to most recent thinking block if present; otherwise create one.
          let attached = false
          for (let i = content.length - 1; i >= 0; i--) {
            const p = content[i]
            if (p.type === 'thinking') {
              p.signature = (p.signature ?? '') + event.signature
              attached = true
              break
            }
          }
          if (!attached) {
            currentThinking = { type: 'thinking', text: '', signature: event.signature }
            content.push(currentThinking)
          }
        }
        break
      case 'text_delta':
        currentThinking = null
        if (!currentText) {
          currentText = { type: 'text', text: event.text }
          content.push(currentText)
        } else {
          currentText.text += event.text
        }
        break
      case 'tool_call_start':
        flushTextAndThinking()
        pendingTools.set(event.index, {
          index: event.index,
          id: event.id,
          name: event.name,
          args: '',
          ...(event.thoughtSignature ? { thoughtSignature: event.thoughtSignature } : {}),
          flushed: false,
        })
        break
      case 'tool_call_delta': {
        const tool = pendingTools.get(event.index)
        if (tool) tool.args += event.argumentsDelta
        break
      }
      case 'tool_call_end': {
        const tool = pendingTools.get(event.index)
        if (tool) finalizeTool(tool)
        break
      }
      case 'usage':
        mergeUsage(usage, event.usage)
        break
      case 'message_end':
        mergeUsage(usage, event.usage)
        stopReason = event.stopReason
        break
      case 'error':
        throw new CanonicalProtocolError(event.status ?? 502, event.code, event.message)
    }
  }

  for (const idx of [...pendingTools.keys()].sort((a, b) => a - b)) {
    const tool = pendingTools.get(idx)
    if (tool && !tool.flushed) finalizeTool(tool)
  }

  if (stopReason === 'stop' && content.some((p) => p.type === 'tool_use')) {
    stopReason = 'tool_use'
  }

  return {
    id,
    model,
    content,
    stopReason,
    usage,
  }
}

// ---------------------------------------------------------------------------
// Client SSE Encoders
// ---------------------------------------------------------------------------

export interface ClientSseEncoder {
  readonly contentType: string
  push(event: CanonicalStreamEvent): string[]
  finish(): string[]
}

function sseData(payload: unknown): string {
  return `data: ${JSON.stringify(payload)}\n\n`
}

function sseNamed(eventName: string, payload: unknown): string {
  return `event: ${eventName}\ndata: ${JSON.stringify(payload)}\n\n`
}

function createOpenAiChatSseEncoder(opts: {
  model: string
  requestId: string
  includeUsage?: boolean
}): ClientSseEncoder {
  let id = opts.requestId || `chatcmpl_${randomUUID().replaceAll('-', '')}`
  const model = opts.model
  const created = Math.floor(Date.now() / 1000)
  const usage = emptyUsage()
  let sentRole = false
  let done = false
  let hasToolCalls = false

  const makeChunk = (delta: Obj, finishReason: string | null): string =>
    sseData({
      id,
      object: 'chat.completion.chunk',
      created,
      model,
      choices: [{ index: 0, delta, finish_reason: finishReason }],
    })

  const ensureRoleChunk = (out: string[]): void => {
    if (sentRole) return
    sentRole = true
    out.push(makeChunk({ role: 'assistant', content: '' }, null))
  }

  return {
    contentType: 'text/event-stream; charset=utf-8',
    push(event: CanonicalStreamEvent): string[] {
      if (done) return []
      const out: string[] = []
      switch (event.type) {
        case 'message_start':
          if (event.id) id = event.id
          ensureRoleChunk(out)
          break
        case 'thinking_delta':
          ensureRoleChunk(out)
          out.push(makeChunk({ reasoning_content: event.text }, null))
          break
        case 'thinking_signature':
          break
        case 'text_delta':
          ensureRoleChunk(out)
          out.push(makeChunk({ content: event.text }, null))
          break
        case 'tool_call_start':
          hasToolCalls = true
          ensureRoleChunk(out)
          out.push(
            makeChunk(
              {
                tool_calls: [
                  {
                    index: event.index,
                    id: event.id,
                    type: 'function',
                    function: { name: event.name, arguments: '' },
                  },
                ],
              },
              null,
            ),
          )
          break
        case 'tool_call_delta':
          ensureRoleChunk(out)
          out.push(
            makeChunk(
              {
                tool_calls: [
                  {
                    index: event.index,
                    function: { arguments: event.argumentsDelta },
                  },
                ],
              },
              null,
            ),
          )
          break
        case 'tool_call_end':
          break
        case 'usage':
          mergeUsage(usage, event.usage)
          break
        case 'message_end': {
          mergeUsage(usage, event.usage)
          ensureRoleChunk(out)
          const effectiveStop =
            event.stopReason === 'stop' && hasToolCalls ? 'tool_use' : event.stopReason
          out.push(makeChunk({}, toOpenAiChatFinishReason(effectiveStop)))
          if (opts.includeUsage) {
            out.push(
              sseData({
                id,
                object: 'chat.completion.chunk',
                created,
                model,
                choices: [],
                usage: openAiChatUsageObject(usage),
              }),
            )
          }
          out.push('data: [DONE]\n\n')
          done = true
          break
        }
        case 'error':
          out.push(
            sseData({
              error: {
                message: event.message,
                type: event.code,
                code: event.code,
              },
            }),
          )
          done = true
          break
      }
      return out
    },
    finish(): string[] {
      if (done) return []
      done = true
      const out: string[] = []
      ensureRoleChunk(out)
      out.push(makeChunk({}, hasToolCalls ? 'tool_calls' : 'stop'))
      if (opts.includeUsage) {
        out.push(
          sseData({
            id,
            object: 'chat.completion.chunk',
            created,
            model,
            choices: [],
            usage: openAiChatUsageObject(usage),
          }),
        )
      }
      out.push('data: [DONE]\n\n')
      return out
    },
  }
}

function createOpenAiResponsesSseEncoder(opts: {
  model: string
  requestId: string
}): ClientSseEncoder {
  let responseId = opts.requestId || `resp_${randomUUID().replaceAll('-', '')}`
  const model = opts.model
  const createdAt = Math.floor(Date.now() / 1000)
  const usage = emptyUsage()
  let started = false
  let done = false
  let nextOutputIndex = 0
  let seq = 0

  const completedOutput: Obj[] = []
  let fullOutputText = ''

  let openReasoning: { outputIndex: number; itemId: string; text: string } | null = null
  let openMessage: { outputIndex: number; itemId: string; text: string } | null = null
  const openTools = new Map<
    number,
    { outputIndex: number; itemId: string; callId: string; name: string; args: string }
  >()

  const nextSeq = (): number => seq++

  const baseResponse = (status: string): Obj => ({
    id: responseId,
    object: 'response',
    created_at: createdAt,
    status,
    model,
    output: [],
  })

  const ensureStarted = (out: string[]): void => {
    if (started) return
    started = true
    out.push(
      sseNamed('response.created', {
        type: 'response.created',
        sequence_number: nextSeq(),
        response: baseResponse('in_progress'),
      }),
    )
    out.push(
      sseNamed('response.in_progress', {
        type: 'response.in_progress',
        sequence_number: nextSeq(),
        response: baseResponse('in_progress'),
      }),
    )
  }

  const closeReasoning = (out: string[]): void => {
    if (!openReasoning) return
    const r = openReasoning
    openReasoning = null
    out.push(
      sseNamed('response.reasoning_summary_text.done', {
        type: 'response.reasoning_summary_text.done',
        sequence_number: nextSeq(),
        item_id: r.itemId,
        output_index: r.outputIndex,
        summary_index: 0,
        text: r.text,
      }),
    )
    const item: Obj = {
      id: r.itemId,
      type: 'reasoning',
      status: 'completed',
      summary: [{ type: 'summary_text', text: r.text }],
    }
    completedOutput.push(item)
    out.push(
      sseNamed('response.output_item.done', {
        type: 'response.output_item.done',
        sequence_number: nextSeq(),
        output_index: r.outputIndex,
        item,
      }),
    )
  }

  const closeMessage = (out: string[]): void => {
    if (!openMessage) return
    const m = openMessage
    openMessage = null
    out.push(
      sseNamed('response.output_text.done', {
        type: 'response.output_text.done',
        sequence_number: nextSeq(),
        item_id: m.itemId,
        output_index: m.outputIndex,
        content_index: 0,
        text: m.text,
      }),
    )
    const part: Obj = { type: 'output_text', text: m.text, annotations: [] }
    out.push(
      sseNamed('response.content_part.done', {
        type: 'response.content_part.done',
        sequence_number: nextSeq(),
        item_id: m.itemId,
        output_index: m.outputIndex,
        content_index: 0,
        part,
      }),
    )
    const item: Obj = {
      id: m.itemId,
      type: 'message',
      role: 'assistant',
      status: 'completed',
      content: [part],
    }
    completedOutput.push(item)
    out.push(
      sseNamed('response.output_item.done', {
        type: 'response.output_item.done',
        sequence_number: nextSeq(),
        output_index: m.outputIndex,
        item,
      }),
    )
  }

  const closeTool = (toolIndex: number, out: string[]): void => {
    const t = openTools.get(toolIndex)
    if (!t) return
    openTools.delete(toolIndex)
    out.push(
      sseNamed('response.function_call_arguments.done', {
        type: 'response.function_call_arguments.done',
        sequence_number: nextSeq(),
        item_id: t.itemId,
        output_index: t.outputIndex,
        arguments: t.args,
      }),
    )
    const item: Obj = {
      id: t.itemId,
      type: 'function_call',
      call_id: t.callId,
      name: t.name,
      arguments: t.args,
      status: 'completed',
    }
    completedOutput.push(item)
    out.push(
      sseNamed('response.output_item.done', {
        type: 'response.output_item.done',
        sequence_number: nextSeq(),
        output_index: t.outputIndex,
        item,
      }),
    )
  }

  const emitCompleted = (stopReason: CanonicalStopReason, out: string[]): void => {
    closeReasoning(out)
    closeMessage(out)
    for (const idx of [...openTools.keys()].sort((a, b) => a - b)) {
      closeTool(idx, out)
    }
    const isIncomplete = stopReason === 'length' || stopReason === 'content_filter'
    const status = isIncomplete ? 'incomplete' : 'completed'
    const eventName = isIncomplete ? 'response.incomplete' : 'response.completed'
    const finalResp: Obj = {
      id: responseId,
      object: 'response',
      created_at: createdAt,
      status,
      model,
      output: completedOutput,
      output_text: fullOutputText,
      usage: openAiResponsesUsageObject(usage),
      ...(isIncomplete
        ? {
            incomplete_details: {
              reason: stopReason === 'content_filter' ? 'content_filter' : 'max_output_tokens',
            },
          }
        : {}),
    }
    out.push(
      sseNamed(eventName, {
        type: eventName,
        sequence_number: nextSeq(),
        response: finalResp,
      }),
    )
  }

  return {
    contentType: 'text/event-stream; charset=utf-8',
    push(event: CanonicalStreamEvent): string[] {
      if (done) return []
      const out: string[] = []
      switch (event.type) {
        case 'message_start':
          if (event.id) responseId = event.id
          ensureStarted(out)
          break
        case 'thinking_delta':
          ensureStarted(out)
          closeMessage(out)
          if (!openReasoning) {
            const outputIndex = nextOutputIndex++
            const itemId = `rs_${randomUUID().replaceAll('-', '').slice(0, 16)}`
            openReasoning = { outputIndex, itemId, text: '' }
            out.push(
              sseNamed('response.output_item.added', {
                type: 'response.output_item.added',
                sequence_number: nextSeq(),
                output_index: outputIndex,
                item: { id: itemId, type: 'reasoning', status: 'in_progress', summary: [] },
              }),
            )
          }
          openReasoning.text += event.text
          out.push(
            sseNamed('response.reasoning_summary_text.delta', {
              type: 'response.reasoning_summary_text.delta',
              sequence_number: nextSeq(),
              item_id: openReasoning.itemId,
              output_index: openReasoning.outputIndex,
              summary_index: 0,
              delta: event.text,
            }),
          )
          break
        case 'thinking_signature':
          break
        case 'text_delta':
          ensureStarted(out)
          closeReasoning(out)
          if (!openMessage) {
            const outputIndex = nextOutputIndex++
            const itemId = `msg_${randomUUID().replaceAll('-', '').slice(0, 16)}`
            openMessage = { outputIndex, itemId, text: '' }
            out.push(
              sseNamed('response.output_item.added', {
                type: 'response.output_item.added',
                sequence_number: nextSeq(),
                output_index: outputIndex,
                item: {
                  id: itemId,
                  type: 'message',
                  role: 'assistant',
                  status: 'in_progress',
                  content: [],
                },
              }),
            )
            out.push(
              sseNamed('response.content_part.added', {
                type: 'response.content_part.added',
                sequence_number: nextSeq(),
                item_id: itemId,
                output_index: outputIndex,
                content_index: 0,
                part: { type: 'output_text', text: '', annotations: [] },
              }),
            )
          }
          openMessage.text += event.text
          fullOutputText += event.text
          out.push(
            sseNamed('response.output_text.delta', {
              type: 'response.output_text.delta',
              sequence_number: nextSeq(),
              item_id: openMessage.itemId,
              output_index: openMessage.outputIndex,
              content_index: 0,
              delta: event.text,
            }),
          )
          break
        case 'tool_call_start': {
          ensureStarted(out)
          closeReasoning(out)
          closeMessage(out)
          const outputIndex = nextOutputIndex++
          const itemId = `fc_${randomUUID().replaceAll('-', '').slice(0, 16)}`
          const entry = {
            outputIndex,
            itemId,
            callId: event.id,
            name: event.name,
            args: '',
          }
          openTools.set(event.index, entry)
          out.push(
            sseNamed('response.output_item.added', {
              type: 'response.output_item.added',
              sequence_number: nextSeq(),
              output_index: outputIndex,
              item: {
                id: itemId,
                type: 'function_call',
                call_id: event.id,
                name: event.name,
                arguments: '',
                status: 'in_progress',
              },
            }),
          )
          break
        }
        case 'tool_call_delta': {
          const entry = openTools.get(event.index)
          if (entry) {
            entry.args += event.argumentsDelta
            out.push(
              sseNamed('response.function_call_arguments.delta', {
                type: 'response.function_call_arguments.delta',
                sequence_number: nextSeq(),
                item_id: entry.itemId,
                output_index: entry.outputIndex,
                delta: event.argumentsDelta,
              }),
            )
          }
          break
        }
        case 'tool_call_end':
          closeTool(event.index, out)
          break
        case 'usage':
          mergeUsage(usage, event.usage)
          break
        case 'message_end':
          ensureStarted(out)
          mergeUsage(usage, event.usage)
          emitCompleted(event.stopReason, out)
          done = true
          break
        case 'error':
          out.push(
            sseNamed('error', {
              type: 'error',
              sequence_number: nextSeq(),
              error: { code: event.code, message: event.message },
            }),
          )
          done = true
          break
      }
      return out
    },
    finish(): string[] {
      if (done) return []
      done = true
      const out: string[] = []
      ensureStarted(out)
      emitCompleted('stop', out)
      return out
    },
  }
}

function createAnthropicSseEncoder(opts: {
  model: string
  requestId: string
}): ClientSseEncoder {
  let msgId = opts.requestId || `msg_${randomUUID().replaceAll('-', '')}`
  const model = opts.model
  const usage = emptyUsage()
  let started = false
  let done = false
  let nextBlockIndex = 0
  let openBlock:
    | { kind: 'thinking'; blockIndex: number }
    | { kind: 'text'; blockIndex: number }
    | { kind: 'tool'; blockIndex: number; toolIndex: number }
    | null = null
  const toolToBlockIndex = new Map<number, number>()
  const closedToolIndices = new Set<number>()

  const ensureStarted = (out: string[]): void => {
    if (started) return
    started = true
    out.push(
      sseNamed('message_start', {
        type: 'message_start',
        message: {
          id: msgId,
          type: 'message',
          role: 'assistant',
          model,
          content: [],
          stop_reason: null,
          stop_sequence: null,
          usage: {
            input_tokens: usage.inputTokens,
            cache_read_input_tokens: usage.cacheReadTokens,
            cache_creation_input_tokens: usage.cacheWriteTokens,
            output_tokens: 0,
          },
        },
      }),
    )
  }

  const closeCurrentBlock = (out: string[]): void => {
    if (!openBlock) return
    if (openBlock.kind === 'tool') {
      closedToolIndices.add(openBlock.toolIndex)
    }
    out.push(
      sseNamed('content_block_stop', {
        type: 'content_block_stop',
        index: openBlock.blockIndex,
      }),
    )
    openBlock = null
  }

  return {
    contentType: 'text/event-stream; charset=utf-8',
    push(event: CanonicalStreamEvent): string[] {
      if (done) return []
      const out: string[] = []
      switch (event.type) {
        case 'message_start':
          if (event.id) msgId = event.id
          ensureStarted(out)
          break
        case 'thinking_delta':
          ensureStarted(out)
          if (openBlock?.kind !== 'thinking') {
            closeCurrentBlock(out)
            const blockIndex = nextBlockIndex++
            openBlock = { kind: 'thinking', blockIndex }
            out.push(
              sseNamed('content_block_start', {
                type: 'content_block_start',
                index: blockIndex,
                content_block: { type: 'thinking', thinking: '' },
              }),
            )
          }
          out.push(
            sseNamed('content_block_delta', {
              type: 'content_block_delta',
              index: openBlock.blockIndex,
              delta: { type: 'thinking_delta', thinking: event.text },
            }),
          )
          break
        case 'thinking_signature':
          if (openBlock?.kind === 'thinking') {
            out.push(
              sseNamed('content_block_delta', {
                type: 'content_block_delta',
                index: openBlock.blockIndex,
                delta: { type: 'signature_delta', signature: event.signature },
              }),
            )
          }
          break
        case 'text_delta':
          ensureStarted(out)
          if (openBlock?.kind !== 'text') {
            closeCurrentBlock(out)
            const blockIndex = nextBlockIndex++
            openBlock = { kind: 'text', blockIndex }
            out.push(
              sseNamed('content_block_start', {
                type: 'content_block_start',
                index: blockIndex,
                content_block: { type: 'text', text: '' },
              }),
            )
          }
          out.push(
            sseNamed('content_block_delta', {
              type: 'content_block_delta',
              index: openBlock.blockIndex,
              delta: { type: 'text_delta', text: event.text },
            }),
          )
          break
        case 'tool_call_start': {
          ensureStarted(out)
          closeCurrentBlock(out)
          const blockIndex = nextBlockIndex++
          toolToBlockIndex.set(event.index, blockIndex)
          openBlock = { kind: 'tool', blockIndex, toolIndex: event.index }
          out.push(
            sseNamed('content_block_start', {
              type: 'content_block_start',
              index: blockIndex,
              content_block: {
                type: 'tool_use',
                id: event.id,
                name: event.name,
                input: {},
              },
            }),
          )
          break
        }
        case 'tool_call_delta': {
          const blockIndex = toolToBlockIndex.get(event.index)
          if (blockIndex !== undefined) {
            out.push(
              sseNamed('content_block_delta', {
                type: 'content_block_delta',
                index: blockIndex,
                delta: { type: 'input_json_delta', partial_json: event.argumentsDelta },
              }),
            )
          }
          break
        }
        case 'tool_call_end':
          if (openBlock?.kind === 'tool' && openBlock.toolIndex === event.index) {
            closeCurrentBlock(out)
          } else {
            const blockIndex = toolToBlockIndex.get(event.index)
            if (blockIndex !== undefined && !closedToolIndices.has(event.index)) {
              closedToolIndices.add(event.index)
              out.push(
                sseNamed('content_block_stop', {
                  type: 'content_block_stop',
                  index: blockIndex,
                }),
              )
            }
          }
          break
        case 'usage':
          mergeUsage(usage, event.usage)
          break
        case 'message_end': {
          ensureStarted(out)
          closeCurrentBlock(out)
          mergeUsage(usage, event.usage)
          const effectiveStop =
            event.stopReason === 'stop' && toolToBlockIndex.size > 0 ? 'tool_use' : event.stopReason
          out.push(
            sseNamed('message_delta', {
              type: 'message_delta',
              delta: {
                stop_reason: toAnthropicStopReason(effectiveStop),
                stop_sequence: null,
              },
              usage: anthropicUsageObject(usage),
            }),
          )
          out.push(sseNamed('message_stop', { type: 'message_stop' }))
          done = true
          break
        }
        case 'error':
          out.push(
            sseNamed('error', {
              type: 'error',
              error: { type: event.code, message: event.message },
            }),
          )
          done = true
          break
      }
      return out
    },
    finish(): string[] {
      if (done) return []
      done = true
      const out: string[] = []
      ensureStarted(out)
      closeCurrentBlock(out)
      out.push(
        sseNamed('message_delta', {
          type: 'message_delta',
          delta: {
            stop_reason: toolToBlockIndex.size > 0 ? 'tool_use' : 'end_turn',
            stop_sequence: null,
          },
          usage: anthropicUsageObject(usage),
        }),
      )
      out.push(sseNamed('message_stop', { type: 'message_stop' }))
      return out
    },
  }
}

function createGeminiSseEncoder(opts: {
  model: string
  requestId: string
  geminiAltSse?: boolean
}): ClientSseEncoder {
  const altSse = opts.geminiAltSse !== false
  const model = opts.model
  let responseId = opts.requestId || `gem_${randomUUID().replaceAll('-', '')}`
  const usage = emptyUsage()
  let done = false
  let chunkCount = 0

  interface PendingGeminiTool {
    id: string
    name: string
    args: string
    thoughtSignature?: string
  }
  const pendingTools = new Map<number, PendingGeminiTool>()

  const formatChunk = (payload: Obj): string => {
    if (altSse) {
      return `data: ${JSON.stringify(payload)}\n\n`
    }
    const prefix = chunkCount === 0 ? '[\n' : ',\n'
    chunkCount++
    return `${prefix}${JSON.stringify(payload)}`
  }

  const flushTool = (index: number, out: string[]): void => {
    const tool = pendingTools.get(index)
    if (!tool) return
    pendingTools.delete(index)
    out.push(
      formatChunk({
        candidates: [
          {
            content: {
              role: 'model',
              parts: [
                {
                  functionCall: {
                    name: tool.name,
                    args: parseToolArgsJson(tool.args),
                    ...(tool.id ? { id: tool.id } : {}),
                  },
                  ...(tool.thoughtSignature ? { thoughtSignature: tool.thoughtSignature } : {}),
                },
              ],
            },
            index: 0,
          },
        ],
        modelVersion: model,
        responseId,
      }),
    )
  }

  return {
    contentType: altSse ? 'text/event-stream; charset=utf-8' : 'application/json; charset=utf-8',
    push(event: CanonicalStreamEvent): string[] {
      if (done) return []
      const out: string[] = []
      switch (event.type) {
        case 'message_start':
          if (event.id) responseId = event.id
          break
        case 'thinking_delta':
          out.push(
            formatChunk({
              candidates: [
                {
                  content: {
                    role: 'model',
                    parts: [{ text: event.text, thought: true }],
                  },
                  index: 0,
                },
              ],
              modelVersion: model,
              responseId,
            }),
          )
          break
        case 'thinking_signature':
          out.push(
            formatChunk({
              candidates: [
                {
                  content: {
                    role: 'model',
                    parts: [{ text: '', thought: true, thoughtSignature: event.signature }],
                  },
                  index: 0,
                },
              ],
              modelVersion: model,
              responseId,
            }),
          )
          break
        case 'text_delta':
          out.push(
            formatChunk({
              candidates: [
                {
                  content: {
                    role: 'model',
                    parts: [{ text: event.text }],
                  },
                  index: 0,
                },
              ],
              modelVersion: model,
              responseId,
            }),
          )
          break
        case 'tool_call_start':
          pendingTools.set(event.index, {
            id: event.id,
            name: event.name,
            args: '',
            ...(event.thoughtSignature ? { thoughtSignature: event.thoughtSignature } : {}),
          })
          break
        case 'tool_call_delta': {
          const tool = pendingTools.get(event.index)
          if (tool) tool.args += event.argumentsDelta
          break
        }
        case 'tool_call_end':
          flushTool(event.index, out)
          break
        case 'usage':
          mergeUsage(usage, event.usage)
          break
        case 'message_end':
          mergeUsage(usage, event.usage)
          for (const idx of [...pendingTools.keys()].sort((a, b) => a - b)) {
            flushTool(idx, out)
          }
          out.push(
            formatChunk({
              candidates: [
                {
                  content: { role: 'model', parts: [] },
                  finishReason: toGeminiFinishReason(event.stopReason),
                  index: 0,
                },
              ],
              usageMetadata: geminiUsageObject(usage),
              modelVersion: model,
              responseId,
            }),
          )
          if (!altSse) {
            out.push('\n]')
          }
          done = true
          break
        case 'error':
          out.push(
            formatChunk({
              error: {
                code: event.status ?? 502,
                message: event.message,
                status: googleRpcStatus(event.status ?? 502, event.code),
              },
            }),
          )
          if (!altSse) {
            out.push('\n]')
          }
          done = true
          break
      }
      return out
    },
    finish(): string[] {
      if (done) return []
      done = true
      const out: string[] = []
      for (const idx of [...pendingTools.keys()].sort((a, b) => a - b)) {
        flushTool(idx, out)
      }
      out.push(
        formatChunk({
          candidates: [
            {
              content: { role: 'model', parts: [] },
              finishReason: 'STOP',
              index: 0,
            },
          ],
          usageMetadata: geminiUsageObject(usage),
          modelVersion: model,
          responseId,
        }),
      )
      if (!altSse) {
        out.push('\n]')
      }
      return out
    },
  }
}

export function createClientSseEncoder(
  protocol: ExternalProtocol,
  opts: {
    model: string
    requestId: string
    includeUsage?: boolean
    geminiAltSse?: boolean
  },
): ClientSseEncoder {
  switch (protocol) {
    case 'openai_chat':
      return createOpenAiChatSseEncoder(opts)
    case 'openai_responses':
      return createOpenAiResponsesSseEncoder(opts)
    case 'anthropic':
      return createAnthropicSseEncoder(opts)
    case 'gemini':
      return createGeminiSseEncoder(opts)
  }
}

// ---------------------------------------------------------------------------
// Non-streaming JSON Response Formatters
// ---------------------------------------------------------------------------

export function formatClientJsonResponse(
  protocol: ExternalProtocol,
  response: CanonicalResponse,
): Record<string, unknown> {
  const created = Math.floor(Date.now() / 1000)

  if (protocol === 'openai_chat') {
    const texts: string[] = []
    const thoughts: string[] = []
    const toolCalls: Obj[] = []

    for (const part of response.content) {
      if (part.type === 'text') texts.push(part.text)
      else if (part.type === 'thinking' && part.text) thoughts.push(part.text)
      else if (part.type === 'tool_use') {
        toolCalls.push({
          id: part.id,
          type: 'function',
          function: {
            name: part.name,
            arguments: JSON.stringify(part.input ?? {}),
          },
        })
      }
    }

    const message: Obj = {
      role: 'assistant',
      content: texts.length > 0 ? texts.join('') : null,
      ...(thoughts.length > 0 ? { reasoning_content: thoughts.join('') } : {}),
      ...(toolCalls.length > 0 ? { tool_calls: toolCalls } : {}),
    }

    const effectiveStop =
      response.stopReason === 'stop' && toolCalls.length > 0 ? 'tool_use' : response.stopReason

    return {
      id: response.id,
      object: 'chat.completion',
      created,
      model: response.model,
      choices: [
        {
          index: 0,
          message,
          finish_reason: toOpenAiChatFinishReason(effectiveStop),
        },
      ],
      usage: openAiChatUsageObject(response.usage),
    }
  }

  if (protocol === 'openai_responses') {
    const reasoningItems: Obj[] = []
    const textParts: Obj[] = []
    const outputTextPieces: string[] = []
    const callItems: Obj[] = []

    for (let i = 0; i < response.content.length; i++) {
      const part = response.content[i]
      if (part.type === 'thinking' && part.text) {
        reasoningItems.push({
          id: `rs_${i}`,
          type: 'reasoning',
          status: 'completed',
          summary: [{ type: 'summary_text', text: part.text }],
        })
      } else if (part.type === 'text') {
        textParts.push({ type: 'output_text', text: part.text, annotations: [] })
        outputTextPieces.push(part.text)
      } else if (part.type === 'tool_use') {
        callItems.push({
          id: `fc_${i}`,
          type: 'function_call',
          call_id: part.id,
          name: part.name,
          arguments: JSON.stringify(part.input ?? {}),
          status: 'completed',
        })
      }
    }

    const output: Obj[] = [...reasoningItems]
    if (textParts.length > 0) {
      output.push({
        id: 'msg_0',
        type: 'message',
        role: 'assistant',
        status: 'completed',
        content: textParts,
      })
    }
    output.push(...callItems)

    const isIncomplete =
      response.stopReason === 'length' || response.stopReason === 'content_filter'

    return {
      id: response.id,
      object: 'response',
      created_at: created,
      status: isIncomplete ? 'incomplete' : 'completed',
      model: response.model,
      output,
      output_text: outputTextPieces.join(''),
      ...(isIncomplete
        ? {
            incomplete_details: {
              reason:
                response.stopReason === 'content_filter' ? 'content_filter' : 'max_output_tokens',
            },
          }
        : {}),
      usage: openAiResponsesUsageObject(response.usage),
    }
  }

  if (protocol === 'anthropic') {
    const blocks: Obj[] = []
    let hasTools = false
    for (const part of response.content) {
      if (part.type === 'thinking') {
        blocks.push({
          type: 'thinking',
          thinking: part.text,
          ...(part.signature ? { signature: part.signature } : {}),
        })
      } else if (part.type === 'text') {
        blocks.push({ type: 'text', text: part.text })
      } else if (part.type === 'tool_use') {
        hasTools = true
        blocks.push({
          type: 'tool_use',
          id: part.id,
          name: part.name,
          input: part.input ?? {},
        })
      }
    }
    const effectiveStop =
      response.stopReason === 'stop' && hasTools ? 'tool_use' : response.stopReason

    return {
      id: response.id,
      type: 'message',
      role: 'assistant',
      model: response.model,
      content: blocks,
      stop_reason: toAnthropicStopReason(effectiveStop),
      stop_sequence: null,
      usage: anthropicUsageObject(response.usage),
    }
  }

  // gemini
  const parts: Obj[] = []
  for (const part of response.content) {
    if (part.type === 'thinking') {
      parts.push({
        text: part.text,
        thought: true,
        ...(part.signature ? { thoughtSignature: part.signature } : {}),
      })
    } else if (part.type === 'text') {
      parts.push({ text: part.text })
    } else if (part.type === 'tool_use') {
      parts.push({
        functionCall: {
          name: part.name,
          args: part.input ?? {},
          ...(part.id ? { id: part.id } : {}),
        },
        ...(part.thoughtSignature ? { thoughtSignature: part.thoughtSignature } : {}),
      })
    }
  }

  return {
    candidates: [
      {
        content: {
          role: 'model',
          parts,
        },
        finishReason: toGeminiFinishReason(response.stopReason),
        index: 0,
      },
    ],
    usageMetadata: geminiUsageObject(response.usage),
    modelVersion: response.model,
    responseId: response.id,
  }
}

// ---------------------------------------------------------------------------
// Standard Protocol Error Formatters
// ---------------------------------------------------------------------------

function openAiErrorType(status: number, code: string): string {
  if (status === 401) return 'authentication_error'
  if (status === 403) return 'permission_error'
  if (status === 404) return 'not_found_error'
  if (status === 429) return 'rate_limit_error'
  if (status >= 400 && status < 500) return 'invalid_request_error'
  return code || 'server_error'
}

function anthropicErrorType(status: number, code: string): string {
  if (status === 401) return 'authentication_error'
  if (status === 403) return 'permission_error'
  if (status === 404) return 'not_found_error'
  if (status === 429) return 'rate_limit_error'
  if (status === 529) return 'overloaded_error'
  if (status >= 400 && status < 500) return 'invalid_request_error'
  return code === 'overloaded_error' ? 'overloaded_error' : 'api_error'
}

function googleRpcStatus(status: number, code: string): string {
  if (status === 400) return 'INVALID_ARGUMENT'
  if (status === 401) return 'UNAUTHENTICATED'
  if (status === 403) return 'PERMISSION_DENIED'
  if (status === 404) return 'NOT_FOUND'
  if (status === 429) return 'RESOURCE_EXHAUSTED'
  if (status === 503) return 'UNAVAILABLE'
  if (status === 504) return 'DEADLINE_EXCEEDED'
  if (/^[A-Z0-9_]+$/.test(code)) return code
  return 'INTERNAL'
}

export function formatProtocolError(
  protocol: ExternalProtocol,
  status: number,
  code: string,
  message: string,
  requestId: string,
): { status: number; body: Record<string, unknown> } {
  if (protocol === 'anthropic') {
    return {
      status,
      body: {
        type: 'error',
        error: {
          type: anthropicErrorType(status, code),
          message,
        },
        request_id: requestId,
      },
    }
  }

  if (protocol === 'gemini') {
    return {
      status,
      body: {
        error: {
          code: status,
          message,
          status: googleRpcStatus(status, code),
          details: [{ requestId, reason: code }],
        },
      },
    }
  }

  // openai_chat & openai_responses
  return {
    status,
    body: {
      error: {
        message,
        type: openAiErrorType(status, code),
        param: null,
        code,
      },
      request_id: requestId,
    },
  }
}
