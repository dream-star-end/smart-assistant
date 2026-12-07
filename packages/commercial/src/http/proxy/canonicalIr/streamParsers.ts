import { randomUUID } from 'node:crypto'
import { CanonicalProtocolError } from './decoders.js'
import type {
  CanonicalContentPart,
  CanonicalResponse,
  CanonicalStopReason,
  CanonicalStreamEvent,
  CanonicalUsage,
} from './types.js'

type Obj = Record<string, unknown>

export const MAX_SSE_EVENT_BYTES = 4 * 1024 * 1024

interface SseFrame {
  event: string | null
  data: string
}

function isPlainObject(value: unknown): value is Obj {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

function nonNegInt(value: unknown): number {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0 ? Math.floor(value) : 0
}

function emptyUsage(): CanonicalUsage {
  return {
    inputTokens: 0,
    outputTokens: 0,
    cacheReadTokens: 0,
    cacheWriteTokens: 0,
    thoughtsTokens: 0,
  }
}

function parseJsonObjectSafe(value: unknown): Record<string, unknown> {
  if (isPlainObject(value)) return value
  if (typeof value === 'string') {
    const trimmed = value.trim()
    if (!trimmed) return {}
    try {
      const parsed: unknown = JSON.parse(trimmed)
      if (isPlainObject(parsed)) return parsed
      return { value: parsed }
    } catch {
      return { _raw: value }
    }
  }
  return {}
}

function parseSseBlock(block: string): SseFrame | null {
  let event: string | null = null
  const dataLines: string[] = []
  for (const rawLine of block.split(/\r?\n/)) {
    if (!rawLine || rawLine.startsWith(':')) continue
    const colon = rawLine.indexOf(':')
    const field = colon === -1 ? rawLine : rawLine.slice(0, colon)
    let value = colon === -1 ? '' : rawLine.slice(colon + 1)
    if (value.startsWith(' ')) value = value.slice(1)
    if (field === 'event') {
      event = value
    } else if (field === 'data') {
      dataLines.push(value)
    }
  }
  if (dataLines.length === 0) return null
  return { event, data: dataLines.join('\n') }
}

/**
 * Splits an SSE stream into frames safely across arbitrary UTF-8 multi-byte chunk boundaries,
 * enforcing `maxEventBytes` to guard against unbounded buffering.
 */
export async function* splitSseFrames(
  stream: AsyncIterable<Buffer | Uint8Array | string>,
  maxEventBytes = MAX_SSE_EVENT_BYTES,
): AsyncGenerator<SseFrame> {
  const decoder = new TextDecoder('utf-8', { fatal: false })
  let buffer = ''

  for await (const chunk of stream) {
    if (typeof chunk === 'string') {
      buffer += chunk
    } else {
      buffer += decoder.decode(chunk, { stream: true })
    }

    let match: RegExpExecArray | null
    const sepRe = /\r?\n\r?\n/g
    let lastPos = 0
    while ((match = sepRe.exec(buffer)) !== null) {
      const frameLen = match.index - lastPos
      if (frameLen > maxEventBytes) {
        throw new CanonicalProtocolError(
          502,
          'upstream_stream_error',
          'SSE event exceeded maximum allowed size',
        )
      }
      const rawBlock = buffer.slice(lastPos, match.index)
      lastPos = match.index + match[0].length
      const frame = parseSseBlock(rawBlock)
      if (frame) yield frame
    }
    if (lastPos > 0) {
      buffer = buffer.slice(lastPos)
    }
    if (buffer.length > maxEventBytes) {
      throw new CanonicalProtocolError(
        502,
        'upstream_stream_error',
        'SSE event exceeded maximum allowed size',
      )
    }
  }

  // Flush any trailing multi-byte sequence held by TextDecoder.
  buffer += decoder.decode()
  if (buffer.length > maxEventBytes) {
    throw new CanonicalProtocolError(
      502,
      'upstream_stream_error',
      'SSE event exceeded maximum allowed size',
    )
  }
  if (buffer.trim()) {
    const frame = parseSseBlock(buffer)
    if (frame) yield frame
  }
}

// ---------------------------------------------------------------------------
// OpenAI Chat Completions
// ---------------------------------------------------------------------------

function parseOpenAiChatUsage(raw: unknown): CanonicalUsage | undefined {
  if (!isPlainObject(raw)) return undefined
  const prompt = nonNegInt(raw.prompt_tokens)
  const completion = nonNegInt(raw.completion_tokens)
  const promptDetails = isPlainObject(raw.prompt_tokens_details)
    ? raw.prompt_tokens_details
    : undefined
  const completionDetails = isPlainObject(raw.completion_tokens_details)
    ? raw.completion_tokens_details
    : undefined
  const cached = nonNegInt(promptDetails?.cached_tokens)
  const reasoning = nonNegInt(completionDetails?.reasoning_tokens)
  return {
    inputTokens: Math.max(0, prompt - cached),
    outputTokens: completion,
    cacheReadTokens: cached,
    cacheWriteTokens: 0,
    thoughtsTokens: reasoning,
  }
}

function mapOpenAiChatStopReason(
  finishReason: unknown,
  hasToolCalls: boolean,
): CanonicalStopReason {
  if (finishReason === 'length') return 'length'
  if (finishReason === 'content_filter') return 'content_filter'
  if (finishReason === 'tool_calls' || finishReason === 'function_call') return 'tool_use'
  if (hasToolCalls) return 'tool_use'
  return 'stop'
}

export async function* parseOpenAiChatStream(
  stream: AsyncIterable<Buffer | Uint8Array | string>,
  fallbackModel: string,
): AsyncGenerator<CanonicalStreamEvent> {
  let started = false
  let finishReason: unknown
  let lastUsage: CanonicalUsage | undefined
  const startedTools = new Map<number, { id: string; name: string }>()

  for await (const frame of splitSseFrames(stream)) {
    const data = frame.data.trim()
    if (!data || data === '[DONE]') break

    let parsed: unknown
    try {
      parsed = JSON.parse(data)
    } catch {
      continue
    }
    if (!isPlainObject(parsed)) continue

    if (isPlainObject(parsed.error)) {
      const err = parsed.error
      yield {
        type: 'error',
        code:
          typeof err.code === 'string'
            ? err.code
            : typeof err.type === 'string'
              ? err.type
              : 'upstream_error',
        message: typeof err.message === 'string' ? err.message : 'Upstream stream error',
        ...(typeof err.status === 'number' ? { status: err.status } : {}),
      }
      return
    }

    if (!started) {
      started = true
      yield {
        type: 'message_start',
        id:
          typeof parsed.id === 'string' && parsed.id
            ? parsed.id
            : `chatcmpl_${randomUUID().replaceAll('-', '')}`,
        model: typeof parsed.model === 'string' && parsed.model ? parsed.model : fallbackModel,
      }
    }

    const usage = parseOpenAiChatUsage(parsed.usage)
    if (usage) {
      lastUsage = usage
      yield { type: 'usage', usage }
    }

    const choices = Array.isArray(parsed.choices) ? parsed.choices : []
    for (const rawChoice of choices) {
      if (!isPlainObject(rawChoice)) continue
      if (typeof rawChoice.finish_reason === 'string') {
        finishReason = rawChoice.finish_reason
      }
      const delta = isPlainObject(rawChoice.delta) ? rawChoice.delta : undefined
      if (!delta) continue

      const reasoning =
        typeof delta.reasoning_content === 'string'
          ? delta.reasoning_content
          : typeof delta.reasoning === 'string'
            ? delta.reasoning
            : undefined
      if (reasoning) {
        yield { type: 'thinking_delta', text: reasoning }
      }

      if (typeof delta.content === 'string' && delta.content.length > 0) {
        yield { type: 'text_delta', text: delta.content }
      }
      if (typeof delta.refusal === 'string' && delta.refusal.length > 0) {
        yield { type: 'text_delta', text: delta.refusal }
      }

      if (Array.isArray(delta.tool_calls)) {
        for (const rawTc of delta.tool_calls) {
          if (!isPlainObject(rawTc)) continue
          const index = typeof rawTc.index === 'number' ? rawTc.index : 0
          const fn = isPlainObject(rawTc.function) ? rawTc.function : undefined
          const extraGoogle =
            isPlainObject(rawTc.extra_content) && isPlainObject(rawTc.extra_content.google)
              ? rawTc.extra_content.google
              : undefined
          const thoughtSignature =
            typeof rawTc.thoughtSignature === 'string'
              ? rawTc.thoughtSignature
              : typeof rawTc.thought_signature === 'string'
                ? rawTc.thought_signature
                : typeof extraGoogle?.thought_signature === 'string'
                  ? extraGoogle.thought_signature
                  : undefined

          if (!startedTools.has(index)) {
            const id =
              typeof rawTc.id === 'string' && rawTc.id
                ? rawTc.id
                : `call_${randomUUID().replaceAll('-', '').slice(0, 16)}`
            const name = typeof fn?.name === 'string' ? fn.name : ''
            startedTools.set(index, { id, name })
            yield {
              type: 'tool_call_start',
              index,
              id,
              name,
              ...(thoughtSignature ? { thoughtSignature } : {}),
            }
          }

          if (typeof fn?.arguments === 'string' && fn.arguments.length > 0) {
            yield {
              type: 'tool_call_delta',
              index,
              argumentsDelta: fn.arguments,
            }
          }
        }
      }
    }
  }

  if (!started) {
    yield {
      type: 'message_start',
      id: `chatcmpl_${randomUUID().replaceAll('-', '')}`,
      model: fallbackModel,
    }
  }

  for (const idx of [...startedTools.keys()].sort((a, b) => a - b)) {
    yield { type: 'tool_call_end', index: idx }
  }

  yield {
    type: 'message_end',
    stopReason: mapOpenAiChatStopReason(finishReason, startedTools.size > 0),
    ...(lastUsage ? { usage: lastUsage } : {}),
  }
}

export function parseOpenAiChatJson(
  json: Record<string, unknown>,
  fallbackModel: string,
): CanonicalResponse {
  const id =
    typeof json.id === 'string' && json.id
      ? json.id
      : `chatcmpl_${randomUUID().replaceAll('-', '')}`
  const model = typeof json.model === 'string' && json.model ? json.model : fallbackModel
  const content: CanonicalContentPart[] = []
  let finishReason: unknown
  let hasToolCalls = false

  const choices = Array.isArray(json.choices) ? json.choices : []
  const first = choices.length > 0 && isPlainObject(choices[0]) ? choices[0] : undefined
  if (first) {
    finishReason = first.finish_reason
    const msg = isPlainObject(first.message) ? first.message : undefined
    if (msg) {
      const reasoning =
        typeof msg.reasoning_content === 'string'
          ? msg.reasoning_content
          : typeof msg.reasoning === 'string'
            ? msg.reasoning
            : undefined
      if (reasoning) {
        content.push({ type: 'thinking', text: reasoning })
      }
      if (typeof msg.content === 'string' && msg.content.length > 0) {
        content.push({ type: 'text', text: msg.content })
      }
      if (typeof msg.refusal === 'string' && msg.refusal.length > 0) {
        content.push({ type: 'text', text: msg.refusal })
      }
      if (Array.isArray(msg.tool_calls)) {
        for (let i = 0; i < msg.tool_calls.length; i++) {
          const tc = msg.tool_calls[i]
          if (!isPlainObject(tc)) continue
          const fn = isPlainObject(tc.function) ? tc.function : tc
          const name = typeof fn.name === 'string' ? fn.name : ''
          if (!name) continue
          hasToolCalls = true
          const extraGoogle =
            isPlainObject(tc.extra_content) && isPlainObject(tc.extra_content.google)
              ? tc.extra_content.google
              : undefined
          const thoughtSignature =
            typeof tc.thoughtSignature === 'string'
              ? tc.thoughtSignature
              : typeof tc.thought_signature === 'string'
                ? tc.thought_signature
                : typeof extraGoogle?.thought_signature === 'string'
                  ? extraGoogle.thought_signature
                  : undefined
          content.push({
            type: 'tool_use',
            id:
              typeof tc.id === 'string' && tc.id
                ? tc.id
                : `call_${randomUUID().replaceAll('-', '').slice(0, 16)}_${i}`,
            name,
            input: parseJsonObjectSafe(fn.arguments),
            ...(thoughtSignature ? { thoughtSignature } : {}),
          })
        }
      }
    }
  }

  return {
    id,
    model,
    content,
    stopReason: mapOpenAiChatStopReason(finishReason, hasToolCalls),
    usage: parseOpenAiChatUsage(json.usage) ?? emptyUsage(),
  }
}

// ---------------------------------------------------------------------------
// OpenAI Responses API
// ---------------------------------------------------------------------------

function parseOpenAiResponsesUsage(raw: unknown): CanonicalUsage | undefined {
  if (!isPlainObject(raw)) return undefined
  const input = nonNegInt(raw.input_tokens)
  const output = nonNegInt(raw.output_tokens)
  const inDetails = isPlainObject(raw.input_tokens_details) ? raw.input_tokens_details : undefined
  const outDetails = isPlainObject(raw.output_tokens_details)
    ? raw.output_tokens_details
    : undefined
  const cached = nonNegInt(inDetails?.cached_tokens)
  const written = nonNegInt(inDetails?.cache_write_tokens)
  const reasoning = nonNegInt(outDetails?.reasoning_tokens)
  return {
    inputTokens: Math.max(0, input - cached - written),
    outputTokens: output,
    cacheReadTokens: cached,
    cacheWriteTokens: written,
    thoughtsTokens: reasoning,
  }
}

function mapOpenAiResponsesStopReason(
  response: Obj | undefined,
  hasToolCalls: boolean,
): CanonicalStopReason {
  if (response?.status === 'incomplete') {
    const details = isPlainObject(response.incomplete_details)
      ? response.incomplete_details
      : undefined
    if (details?.reason === 'content_filter') return 'content_filter'
    return 'length'
  }
  if (response?.status === 'failed') return 'error'
  if (hasToolCalls) return 'tool_use'
  return 'stop'
}

export async function* parseOpenAiResponsesStream(
  stream: AsyncIterable<Buffer | Uint8Array | string>,
  fallbackModel: string,
): AsyncGenerator<CanonicalStreamEvent> {
  let started = false
  let completed = false
  let lastUsage: CanonicalUsage | undefined
  let finalResponse: Obj | undefined
  let nextToolIndex = 0

  interface TrackedRespTool {
    toolIndex: number
    itemId: string
    outputIndex: number | undefined
    callId: string
    name: string
    sawDelta: boolean
    ended: boolean
  }

  const toolsByItemId = new Map<string, TrackedRespTool>()
  const toolsByOutputIndex = new Map<number, TrackedRespTool>()
  const allTools: TrackedRespTool[] = []

  const findTool = (itemId: unknown, outputIndex: unknown): TrackedRespTool | undefined => {
    if (typeof itemId === 'string' && toolsByItemId.has(itemId)) {
      return toolsByItemId.get(itemId)
    }
    if (typeof outputIndex === 'number' && toolsByOutputIndex.has(outputIndex)) {
      return toolsByOutputIndex.get(outputIndex)
    }
    return undefined
  }

  for await (const frame of splitSseFrames(stream)) {
    const data = frame.data.trim()
    if (!data || data === '[DONE]') continue

    let parsed: unknown
    try {
      parsed = JSON.parse(data)
    } catch {
      continue
    }
    if (!isPlainObject(parsed)) continue

    const eventType = typeof parsed.type === 'string' ? parsed.type : (frame.event ?? '')

    if (eventType === 'error' || eventType === 'response.failed') {
      const errObj = isPlainObject(parsed.error)
        ? parsed.error
        : isPlainObject(parsed.response) && isPlainObject(parsed.response.error)
          ? parsed.response.error
          : undefined
      yield {
        type: 'error',
        code:
          typeof errObj?.code === 'string'
            ? errObj.code
            : typeof errObj?.type === 'string'
              ? errObj.type
              : 'upstream_error',
        message:
          typeof errObj?.message === 'string'
            ? errObj.message
            : typeof parsed.message === 'string'
              ? parsed.message
              : 'OpenAI Responses stream failed',
      }
      return
    }

    if (eventType === 'response.created' || eventType === 'response.in_progress') {
      if (!started) {
        started = true
        const resp = isPlainObject(parsed.response) ? parsed.response : undefined
        yield {
          type: 'message_start',
          id:
            typeof resp?.id === 'string' && resp.id
              ? resp.id
              : `resp_${randomUUID().replaceAll('-', '')}`,
          model: typeof resp?.model === 'string' && resp.model ? resp.model : fallbackModel,
        }
      }
      continue
    }

    if (!started) {
      started = true
      yield {
        type: 'message_start',
        id: `resp_${randomUUID().replaceAll('-', '')}`,
        model: fallbackModel,
      }
    }

    if (eventType === 'response.output_text.delta' || eventType === 'response.refusal.delta') {
      if (typeof parsed.delta === 'string' && parsed.delta.length > 0) {
        yield { type: 'text_delta', text: parsed.delta }
      }
      continue
    }

    if (
      eventType === 'response.reasoning_summary_text.delta' ||
      eventType === 'response.reasoning_text.delta'
    ) {
      if (typeof parsed.delta === 'string' && parsed.delta.length > 0) {
        yield { type: 'thinking_delta', text: parsed.delta }
      }
      continue
    }

    if (eventType === 'response.output_item.added') {
      const item = isPlainObject(parsed.item) ? parsed.item : undefined
      if (item && item.type === 'function_call') {
        const toolIndex = nextToolIndex++
        const itemId = typeof item.id === 'string' && item.id ? item.id : `fc_${toolIndex}`
        const callId = typeof item.call_id === 'string' && item.call_id ? item.call_id : itemId
        const name = typeof item.name === 'string' ? item.name : ''
        const outputIndex =
          typeof parsed.output_index === 'number' ? parsed.output_index : undefined
        const tracked: TrackedRespTool = {
          toolIndex,
          itemId,
          outputIndex,
          callId,
          name,
          sawDelta: false,
          ended: false,
        }
        toolsByItemId.set(itemId, tracked)
        if (outputIndex !== undefined) toolsByOutputIndex.set(outputIndex, tracked)
        allTools.push(tracked)
        yield { type: 'tool_call_start', index: toolIndex, id: callId, name }
      }
      continue
    }

    if (eventType === 'response.function_call_arguments.delta') {
      const tracked = findTool(parsed.item_id, parsed.output_index)
      if (tracked && typeof parsed.delta === 'string' && parsed.delta.length > 0) {
        tracked.sawDelta = true
        yield {
          type: 'tool_call_delta',
          index: tracked.toolIndex,
          argumentsDelta: parsed.delta,
        }
      }
      continue
    }

    if (eventType === 'response.function_call_arguments.done') {
      const tracked = findTool(parsed.item_id, parsed.output_index)
      if (
        tracked &&
        !tracked.sawDelta &&
        typeof parsed.arguments === 'string' &&
        parsed.arguments.length > 0
      ) {
        tracked.sawDelta = true
        yield {
          type: 'tool_call_delta',
          index: tracked.toolIndex,
          argumentsDelta: parsed.arguments,
        }
      }
      continue
    }

    if (eventType === 'response.output_item.done') {
      const item = isPlainObject(parsed.item) ? parsed.item : undefined
      if (item && item.type === 'function_call') {
        let tracked = findTool(item.id, parsed.output_index)
        if (!tracked) {
          const toolIndex = nextToolIndex++
          const itemId = typeof item.id === 'string' && item.id ? item.id : `fc_${toolIndex}`
          const callId = typeof item.call_id === 'string' && item.call_id ? item.call_id : itemId
          const name = typeof item.name === 'string' ? item.name : ''
          const outputIndex =
            typeof parsed.output_index === 'number' ? parsed.output_index : undefined
          tracked = {
            toolIndex,
            itemId,
            outputIndex,
            callId,
            name,
            sawDelta: false,
            ended: false,
          }
          toolsByItemId.set(itemId, tracked)
          if (outputIndex !== undefined) toolsByOutputIndex.set(outputIndex, tracked)
          allTools.push(tracked)
          yield { type: 'tool_call_start', index: toolIndex, id: callId, name }
        }
        if (!tracked.sawDelta && typeof item.arguments === 'string' && item.arguments.length > 0) {
          tracked.sawDelta = true
          yield {
            type: 'tool_call_delta',
            index: tracked.toolIndex,
            argumentsDelta: item.arguments,
          }
        }
        if (!tracked.ended) {
          tracked.ended = true
          yield { type: 'tool_call_end', index: tracked.toolIndex }
        }
      }
      continue
    }

    if (eventType === 'response.completed' || eventType === 'response.incomplete') {
      finalResponse = isPlainObject(parsed.response) ? parsed.response : undefined
      const usage = parseOpenAiResponsesUsage(finalResponse?.usage)
      if (usage) {
        lastUsage = usage
        yield { type: 'usage', usage }
      }
      for (const t of allTools) {
        if (!t.ended) {
          t.ended = true
          yield { type: 'tool_call_end', index: t.toolIndex }
        }
      }
      completed = true
      yield {
        type: 'message_end',
        stopReason: mapOpenAiResponsesStopReason(finalResponse, allTools.length > 0),
        ...(lastUsage ? { usage: lastUsage } : {}),
      }
      return
    }
  }

  if (!started) {
    yield {
      type: 'message_start',
      id: `resp_${randomUUID().replaceAll('-', '')}`,
      model: fallbackModel,
    }
  }
  for (const t of allTools) {
    if (!t.ended) {
      t.ended = true
      yield { type: 'tool_call_end', index: t.toolIndex }
    }
  }
  if (!completed) {
    yield {
      type: 'message_end',
      stopReason: mapOpenAiResponsesStopReason(finalResponse, allTools.length > 0),
      ...(lastUsage ? { usage: lastUsage } : {}),
    }
  }
}

export function parseOpenAiResponsesJson(
  json: Record<string, unknown>,
  fallbackModel: string,
): CanonicalResponse {
  const id =
    typeof json.id === 'string' && json.id ? json.id : `resp_${randomUUID().replaceAll('-', '')}`
  const model = typeof json.model === 'string' && json.model ? json.model : fallbackModel
  const content: CanonicalContentPart[] = []
  let hasToolCalls = false

  const output = Array.isArray(json.output) ? json.output : []
  for (let i = 0; i < output.length; i++) {
    const item = output[i]
    if (!isPlainObject(item)) continue
    if (item.type === 'reasoning') {
      const texts: string[] = []
      if (Array.isArray(item.summary)) {
        for (const s of item.summary) {
          if (isPlainObject(s) && typeof s.text === 'string' && s.text) texts.push(s.text)
        }
      }
      if (Array.isArray(item.content)) {
        for (const c of item.content) {
          if (isPlainObject(c) && typeof c.text === 'string' && c.text) texts.push(c.text)
        }
      }
      if (texts.length > 0) {
        content.push({ type: 'thinking', text: texts.join('\n') })
      }
    } else if (item.type === 'message') {
      const parts = Array.isArray(item.content) ? item.content : []
      for (const p of parts) {
        if (!isPlainObject(p)) continue
        if (
          (p.type === 'output_text' || p.type === 'text') &&
          typeof p.text === 'string' &&
          p.text.length > 0
        ) {
          content.push({ type: 'text', text: p.text })
        } else if (p.type === 'refusal' && typeof p.refusal === 'string' && p.refusal.length > 0) {
          content.push({ type: 'text', text: p.refusal })
        }
      }
    } else if (item.type === 'function_call') {
      const name = typeof item.name === 'string' ? item.name : ''
      if (!name) continue
      hasToolCalls = true
      content.push({
        type: 'tool_use',
        id:
          typeof item.call_id === 'string' && item.call_id
            ? item.call_id
            : typeof item.id === 'string' && item.id
              ? item.id
              : `call_resp_${i}`,
        name,
        input: parseJsonObjectSafe(item.arguments),
      })
    }
  }

  if (content.length === 0 && typeof json.output_text === 'string' && json.output_text.length > 0) {
    content.push({ type: 'text', text: json.output_text })
  }

  return {
    id,
    model,
    content,
    stopReason: mapOpenAiResponsesStopReason(json, hasToolCalls),
    usage: parseOpenAiResponsesUsage(json.usage) ?? emptyUsage(),
  }
}

// ---------------------------------------------------------------------------
// Anthropic Messages API
// ---------------------------------------------------------------------------

function parseAnthropicUsagePartial(raw: unknown): Partial<CanonicalUsage> | undefined {
  if (!isPlainObject(raw)) return undefined
  const out: Partial<CanonicalUsage> = {}
  if (typeof raw.input_tokens === 'number') out.inputTokens = nonNegInt(raw.input_tokens)
  if (typeof raw.output_tokens === 'number') out.outputTokens = nonNegInt(raw.output_tokens)
  if (typeof raw.cache_read_input_tokens === 'number') {
    out.cacheReadTokens = nonNegInt(raw.cache_read_input_tokens)
  }
  if (typeof raw.cache_creation_input_tokens === 'number') {
    out.cacheWriteTokens = nonNegInt(raw.cache_creation_input_tokens)
  }
  return Object.keys(out).length > 0 ? out : undefined
}

function mapAnthropicStopReason(stopReason: unknown, hasToolCalls: boolean): CanonicalStopReason {
  if (stopReason === 'max_tokens') return 'length'
  if (stopReason === 'tool_use') return 'tool_use'
  if (stopReason === 'refusal') return 'content_filter'
  if (stopReason === 'end_turn' || stopReason === 'stop_sequence') return 'stop'
  return hasToolCalls ? 'tool_use' : 'stop'
}

export async function* parseAnthropicStream(
  stream: AsyncIterable<Buffer | Uint8Array | string>,
  fallbackModel: string,
): AsyncGenerator<CanonicalStreamEvent> {
  let started = false
  let ended = false
  let stopReasonRaw: unknown
  let nextToolIndex = 0
  let hasTools = false
  const usage: CanonicalUsage = emptyUsage()
  let sawUsage = false
  const blockToToolIndex = new Map<number, number>()
  const closedToolIndices = new Set<number>()

  for await (const frame of splitSseFrames(stream)) {
    const data = frame.data.trim()
    if (!data) continue
    let parsed: unknown
    try {
      parsed = JSON.parse(data)
    } catch {
      continue
    }
    if (!isPlainObject(parsed)) continue

    const eventType = typeof parsed.type === 'string' ? parsed.type : (frame.event ?? '')

    if (eventType === 'error') {
      const err = isPlainObject(parsed.error) ? parsed.error : parsed
      yield {
        type: 'error',
        code: typeof err.type === 'string' ? err.type : 'api_error',
        message: typeof err.message === 'string' ? err.message : 'Anthropic stream error',
      }
      return
    }

    if (eventType === 'message_start') {
      const msg = isPlainObject(parsed.message) ? parsed.message : undefined
      if (!started) {
        started = true
        yield {
          type: 'message_start',
          id:
            typeof msg?.id === 'string' && msg.id
              ? msg.id
              : `msg_${randomUUID().replaceAll('-', '')}`,
          model: typeof msg?.model === 'string' && msg.model ? msg.model : fallbackModel,
        }
      }
      const partial = parseAnthropicUsagePartial(msg?.usage)
      if (partial) {
        sawUsage = true
        Object.assign(usage, partial)
        yield { type: 'usage', usage: partial }
      }
      continue
    }

    if (eventType === 'ping') continue

    if (!started) {
      started = true
      yield {
        type: 'message_start',
        id: `msg_${randomUUID().replaceAll('-', '')}`,
        model: fallbackModel,
      }
    }

    if (eventType === 'content_block_start') {
      const blockIndex = typeof parsed.index === 'number' ? parsed.index : 0
      const block = isPlainObject(parsed.content_block) ? parsed.content_block : undefined
      if (!block) continue
      if (block.type === 'thinking') {
        if (typeof block.thinking === 'string' && block.thinking.length > 0) {
          yield { type: 'thinking_delta', text: block.thinking }
        }
      } else if (block.type === 'text') {
        if (typeof block.text === 'string' && block.text.length > 0) {
          yield { type: 'text_delta', text: block.text }
        }
      } else if (block.type === 'tool_use') {
        const toolIndex = nextToolIndex++
        hasTools = true
        blockToToolIndex.set(blockIndex, toolIndex)
        yield {
          type: 'tool_call_start',
          index: toolIndex,
          id:
            typeof block.id === 'string' && block.id
              ? block.id
              : `toolu_${randomUUID().replaceAll('-', '').slice(0, 16)}`,
          name: typeof block.name === 'string' ? block.name : '',
        }
      }
      continue
    }

    if (eventType === 'content_block_delta') {
      const blockIndex = typeof parsed.index === 'number' ? parsed.index : 0
      const delta = isPlainObject(parsed.delta) ? parsed.delta : undefined
      if (!delta) continue
      if (delta.type === 'text_delta' && typeof delta.text === 'string' && delta.text.length > 0) {
        yield { type: 'text_delta', text: delta.text }
      } else if (
        delta.type === 'thinking_delta' &&
        typeof delta.thinking === 'string' &&
        delta.thinking.length > 0
      ) {
        yield { type: 'thinking_delta', text: delta.thinking }
      } else if (
        delta.type === 'signature_delta' &&
        typeof delta.signature === 'string' &&
        delta.signature.length > 0
      ) {
        yield { type: 'thinking_signature', signature: delta.signature }
      } else if (
        delta.type === 'input_json_delta' &&
        typeof delta.partial_json === 'string' &&
        delta.partial_json.length > 0
      ) {
        const toolIndex = blockToToolIndex.get(blockIndex)
        if (toolIndex !== undefined) {
          yield {
            type: 'tool_call_delta',
            index: toolIndex,
            argumentsDelta: delta.partial_json,
          }
        }
      }
      continue
    }

    if (eventType === 'content_block_stop') {
      const blockIndex = typeof parsed.index === 'number' ? parsed.index : 0
      const toolIndex = blockToToolIndex.get(blockIndex)
      if (toolIndex !== undefined && !closedToolIndices.has(toolIndex)) {
        closedToolIndices.add(toolIndex)
        yield { type: 'tool_call_end', index: toolIndex }
      }
      continue
    }

    if (eventType === 'message_delta') {
      const delta = isPlainObject(parsed.delta) ? parsed.delta : undefined
      if (delta && typeof delta.stop_reason === 'string') {
        stopReasonRaw = delta.stop_reason
      }
      const partial = parseAnthropicUsagePartial(parsed.usage)
      if (partial) {
        sawUsage = true
        Object.assign(usage, partial)
        yield { type: 'usage', usage: partial }
      }
      continue
    }

    if (eventType === 'message_stop') {
      for (const toolIndex of blockToToolIndex.values()) {
        if (!closedToolIndices.has(toolIndex)) {
          closedToolIndices.add(toolIndex)
          yield { type: 'tool_call_end', index: toolIndex }
        }
      }
      ended = true
      yield {
        type: 'message_end',
        stopReason: mapAnthropicStopReason(stopReasonRaw, hasTools),
        ...(sawUsage ? { usage: { ...usage } } : {}),
      }
      return
    }
  }

  if (!started) {
    yield {
      type: 'message_start',
      id: `msg_${randomUUID().replaceAll('-', '')}`,
      model: fallbackModel,
    }
  }
  for (const toolIndex of blockToToolIndex.values()) {
    if (!closedToolIndices.has(toolIndex)) {
      closedToolIndices.add(toolIndex)
      yield { type: 'tool_call_end', index: toolIndex }
    }
  }
  if (!ended) {
    yield {
      type: 'message_end',
      stopReason: mapAnthropicStopReason(stopReasonRaw, hasTools),
      ...(sawUsage ? { usage: { ...usage } } : {}),
    }
  }
}

export function parseAnthropicJson(
  json: Record<string, unknown>,
  fallbackModel: string,
): CanonicalResponse {
  const id =
    typeof json.id === 'string' && json.id ? json.id : `msg_${randomUUID().replaceAll('-', '')}`
  const model = typeof json.model === 'string' && json.model ? json.model : fallbackModel
  const content: CanonicalContentPart[] = []
  let hasToolCalls = false

  const blocks = Array.isArray(json.content) ? json.content : []
  for (let i = 0; i < blocks.length; i++) {
    const b = blocks[i]
    if (!isPlainObject(b)) continue
    if (b.type === 'text' && typeof b.text === 'string' && b.text.length > 0) {
      content.push({ type: 'text', text: b.text })
    } else if (b.type === 'thinking') {
      const text =
        typeof b.thinking === 'string' ? b.thinking : typeof b.text === 'string' ? b.text : ''
      const signature = typeof b.signature === 'string' ? b.signature : undefined
      if (text || signature) {
        content.push({
          type: 'thinking',
          text,
          ...(signature ? { signature } : {}),
        })
      }
    } else if (b.type === 'tool_use') {
      const name = typeof b.name === 'string' ? b.name : ''
      if (!name) continue
      hasToolCalls = true
      content.push({
        type: 'tool_use',
        id:
          typeof b.id === 'string' && b.id
            ? b.id
            : `toolu_${randomUUID().replaceAll('-', '').slice(0, 16)}_${i}`,
        name,
        input: parseJsonObjectSafe(b.input),
      })
    }
  }

  const partial = parseAnthropicUsagePartial(json.usage)
  const usage: CanonicalUsage = { ...emptyUsage(), ...(partial ?? {}) }

  return {
    id,
    model,
    content,
    stopReason: mapAnthropicStopReason(json.stop_reason, hasToolCalls),
    usage,
  }
}

// ---------------------------------------------------------------------------
// Google Gemini (standard v1beta & Antigravity v1internal)
// ---------------------------------------------------------------------------

function unwrapGeminiPayload(raw: Obj, unwrapV1Internal?: boolean): Obj {
  if (unwrapV1Internal && isPlainObject(raw.response)) {
    return raw.response
  }
  return raw
}

function parseGeminiUsage(raw: unknown): CanonicalUsage | undefined {
  if (!isPlainObject(raw)) return undefined
  const prompt = nonNegInt(raw.promptTokenCount)
  const candidates = nonNegInt(raw.candidatesTokenCount)
  const thoughts = nonNegInt(raw.thoughtsTokenCount)
  const cached = nonNegInt(raw.cachedContentTokenCount)
  return {
    inputTokens: Math.max(0, prompt - cached),
    outputTokens: candidates + thoughts,
    cacheReadTokens: cached,
    cacheWriteTokens: 0,
    thoughtsTokens: thoughts,
  }
}

function mapGeminiStopReason(finishReason: unknown, hasToolCalls: boolean): CanonicalStopReason {
  if (finishReason === 'MAX_TOKENS') return 'length'
  if (
    finishReason === 'SAFETY' ||
    finishReason === 'RECITATION' ||
    finishReason === 'BLOCKLIST' ||
    finishReason === 'PROHIBITED_CONTENT' ||
    finishReason === 'SPII'
  ) {
    return 'content_filter'
  }
  if (hasToolCalls) return 'tool_use'
  return 'stop'
}

export async function* parseGeminiStream(
  stream: AsyncIterable<Buffer | Uint8Array | string>,
  fallbackModel: string,
  opts?: { unwrapV1Internal?: boolean },
): AsyncGenerator<CanonicalStreamEvent> {
  let started = false
  let finishReason: unknown
  let lastUsage: CanonicalUsage | undefined
  let nextToolIndex = 0

  for await (const frame of splitSseFrames(stream)) {
    const data = frame.data.trim()
    if (!data || data === '[DONE]') continue
    let parsed: unknown
    try {
      parsed = JSON.parse(data)
    } catch {
      continue
    }
    if (!isPlainObject(parsed)) continue

    // Check error on outer envelope before unwrapping
    if (isPlainObject(parsed.error)) {
      const err = parsed.error
      yield {
        type: 'error',
        code: typeof err.status === 'string' ? err.status : 'gemini_error',
        message: typeof err.message === 'string' ? err.message : 'Gemini upstream error',
        ...(typeof err.code === 'number' ? { status: err.code } : {}),
      }
      return
    }

    const payload = unwrapGeminiPayload(parsed, opts?.unwrapV1Internal)

    if (isPlainObject(payload.error)) {
      const err = payload.error
      yield {
        type: 'error',
        code: typeof err.status === 'string' ? err.status : 'gemini_error',
        message: typeof err.message === 'string' ? err.message : 'Gemini upstream error',
        ...(typeof err.code === 'number' ? { status: err.code } : {}),
      }
      return
    }

    if (
      isPlainObject(payload.promptFeedback) &&
      typeof payload.promptFeedback.blockReason === 'string'
    ) {
      yield {
        type: 'error',
        code: 'content_filter',
        message: `Gemini blocked prompt: ${payload.promptFeedback.blockReason}`,
        status: 400,
      }
      return
    }

    if (!started) {
      started = true
      yield {
        type: 'message_start',
        id:
          typeof payload.responseId === 'string' && payload.responseId
            ? payload.responseId
            : `gem_${randomUUID().replaceAll('-', '')}`,
        model:
          typeof payload.modelVersion === 'string' && payload.modelVersion
            ? payload.modelVersion
            : fallbackModel,
      }
    }

    const usage = parseGeminiUsage(payload.usageMetadata)
    if (usage) {
      lastUsage = usage
      yield { type: 'usage', usage }
    }

    const candidates = Array.isArray(payload.candidates) ? payload.candidates : []
    for (const rawCand of candidates) {
      if (!isPlainObject(rawCand)) continue
      if (typeof rawCand.finishReason === 'string') {
        finishReason = rawCand.finishReason
      }
      const content = isPlainObject(rawCand.content) ? rawCand.content : undefined
      const parts = Array.isArray(content?.parts) ? content.parts : []
      for (const rawPart of parts) {
        if (!isPlainObject(rawPart)) continue
        const thoughtSignature =
          typeof rawPart.thoughtSignature === 'string'
            ? rawPart.thoughtSignature
            : typeof rawPart.thought_signature === 'string'
              ? rawPart.thought_signature
              : undefined

        if (rawPart.thought === true) {
          if (typeof rawPart.text === 'string' && rawPart.text.length > 0) {
            yield { type: 'thinking_delta', text: rawPart.text }
          }
          if (thoughtSignature) {
            yield { type: 'thinking_signature', signature: thoughtSignature }
          }
          continue
        }

        const fc = isPlainObject(rawPart.functionCall)
          ? rawPart.functionCall
          : isPlainObject(rawPart.function_call)
            ? rawPart.function_call
            : undefined
        if (fc) {
          const toolIndex = nextToolIndex++
          const name = typeof fc.name === 'string' ? fc.name : ''
          const id =
            typeof fc.id === 'string' && fc.id
              ? fc.id
              : `call_gem_${randomUUID().replaceAll('-', '').slice(0, 16)}`
          yield {
            type: 'tool_call_start',
            index: toolIndex,
            id,
            name,
            ...(thoughtSignature ? { thoughtSignature } : {}),
          }
          const argsStr = JSON.stringify(isPlainObject(fc.args) ? fc.args : {})
          yield {
            type: 'tool_call_delta',
            index: toolIndex,
            argumentsDelta: argsStr,
          }
          yield { type: 'tool_call_end', index: toolIndex }
          continue
        }

        if (typeof rawPart.text === 'string') {
          if (rawPart.text.length > 0) {
            yield { type: 'text_delta', text: rawPart.text }
          }
          if (thoughtSignature) {
            yield { type: 'thinking_signature', signature: thoughtSignature }
          }
        }
      }
    }
  }

  if (!started) {
    yield {
      type: 'message_start',
      id: `gem_${randomUUID().replaceAll('-', '')}`,
      model: fallbackModel,
    }
  }

  yield {
    type: 'message_end',
    stopReason: mapGeminiStopReason(finishReason, nextToolIndex > 0),
    ...(lastUsage ? { usage: lastUsage } : {}),
  }
}

export function parseGeminiJson(
  json: Record<string, unknown>,
  fallbackModel: string,
  opts?: { unwrapV1Internal?: boolean },
): CanonicalResponse {
  const payload = unwrapGeminiPayload(json, opts?.unwrapV1Internal)
  const id =
    typeof payload.responseId === 'string' && payload.responseId
      ? payload.responseId
      : `gem_${randomUUID().replaceAll('-', '')}`
  const model =
    typeof payload.modelVersion === 'string' && payload.modelVersion
      ? payload.modelVersion
      : fallbackModel

  const content: CanonicalContentPart[] = []
  let finishReason: unknown
  let hasToolCalls = false

  const candidates = Array.isArray(payload.candidates) ? payload.candidates : []
  const first = candidates.length > 0 && isPlainObject(candidates[0]) ? candidates[0] : undefined
  if (first) {
    finishReason = first.finishReason
    const candContent = isPlainObject(first.content) ? first.content : undefined
    const parts = Array.isArray(candContent?.parts) ? candContent.parts : []
    for (let i = 0; i < parts.length; i++) {
      const part = parts[i]
      if (!isPlainObject(part)) continue
      const thoughtSignature =
        typeof part.thoughtSignature === 'string'
          ? part.thoughtSignature
          : typeof part.thought_signature === 'string'
            ? part.thought_signature
            : undefined

      if (part.thought === true) {
        const text = typeof part.text === 'string' ? part.text : ''
        if (text || thoughtSignature) {
          content.push({
            type: 'thinking',
            text,
            ...(thoughtSignature ? { signature: thoughtSignature } : {}),
          })
        }
        continue
      }

      const fc = isPlainObject(part.functionCall)
        ? part.functionCall
        : isPlainObject(part.function_call)
          ? part.function_call
          : undefined
      if (fc) {
        const name = typeof fc.name === 'string' ? fc.name : ''
        if (!name) continue
        hasToolCalls = true
        content.push({
          type: 'tool_use',
          id:
            typeof fc.id === 'string' && fc.id
              ? fc.id
              : `call_gem_${randomUUID().replaceAll('-', '').slice(0, 16)}_${i}`,
          name,
          input: parseJsonObjectSafe(fc.args),
          ...(thoughtSignature ? { thoughtSignature } : {}),
        })
        continue
      }

      if (typeof part.text === 'string' && part.text.length > 0) {
        content.push({ type: 'text', text: part.text })
      } else if (thoughtSignature) {
        // Attach trailing signature to the most recent thinking block if present.
        for (let j = content.length - 1; j >= 0; j--) {
          const prev = content[j]
          if (prev.type === 'thinking' && !prev.signature) {
            prev.signature = thoughtSignature
            break
          }
        }
      }
    }
  }

  return {
    id,
    model,
    content,
    stopReason: mapGeminiStopReason(finishReason, hasToolCalls),
    usage: parseGeminiUsage(payload.usageMetadata) ?? emptyUsage(),
  }
}
