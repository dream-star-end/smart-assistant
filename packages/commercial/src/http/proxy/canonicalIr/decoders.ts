import type {
  CanonicalContentPart,
  CanonicalMessage,
  CanonicalRequest,
  CanonicalThinkingConfig,
  CanonicalThinkingEffort,
  CanonicalTool,
  CanonicalToolChoice,
  ExternalProtocol,
} from './types.js'

type Obj = Record<string, unknown>

export class CanonicalProtocolError extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
    message: string,
  ) {
    super(message)
    this.name = 'CanonicalProtocolError'
  }
}

const DATA_URI_BASE64_RE = /^data:([^;,]+)(?:;[^;,]*)*;base64,([\s\S]*)$/i

function isPlainObject(value: unknown): value is Obj {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

function asObject(value: unknown, field: string): Obj {
  if (!isPlainObject(value)) {
    throw new CanonicalProtocolError(400, 'invalid_request_error', `${field} must be an object`)
  }
  return value
}

function finiteNumber(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) ? value : undefined
}

function positiveInt(value: unknown): number | undefined {
  if (typeof value !== 'number' || !Number.isFinite(value) || value <= 0) return undefined
  return Math.floor(value)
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

function parseImageUrlOrDataUri(url: string): CanonicalContentPart {
  const match = DATA_URI_BASE64_RE.exec(url)
  if (match) {
    return {
      type: 'image',
      mediaType: match[1].trim() || 'image/png',
      data: match[2].replace(/\s+/g, ''),
    }
  }
  return { type: 'image_url', url }
}

function normalizeThinkingEffort(raw: unknown): CanonicalThinkingEffort | undefined {
  if (typeof raw !== 'string') return undefined
  const lower = raw.trim().toLowerCase()
  if (
    lower === 'low' ||
    lower === 'medium' ||
    lower === 'high' ||
    lower === 'xhigh' ||
    lower === 'max'
  ) {
    return lower
  }
  if (lower === 'minimal') return 'low'
  return undefined
}

function pushCanonicalMessage(
  messages: CanonicalMessage[],
  role: 'user' | 'assistant',
  parts: CanonicalContentPart[],
  mergeSameRole = false,
): void {
  if (!parts.length) return
  const prev = messages.at(-1)
  if (mergeSameRole && prev && prev.role === role) {
    prev.content.push(...parts)
    return
  }
  messages.push({ role, content: parts })
}

function extractTextFromStringOrBlocks(value: unknown): string[] {
  if (typeof value === 'string') {
    return value.length > 0 ? [value] : []
  }
  if (!Array.isArray(value)) return []
  const out: string[] = []
  for (const item of value) {
    if (typeof item === 'string') {
      if (item.length > 0) out.push(item)
    } else if (isPlainObject(item) && typeof item.text === 'string' && item.text.length > 0) {
      out.push(item.text)
    }
  }
  return out
}

function decodeOpenAiToolChoice(raw: unknown): CanonicalToolChoice | undefined {
  if (raw === undefined || raw === null) return undefined
  if (typeof raw === 'string') {
    if (raw === 'auto') return { type: 'auto' }
    if (raw === 'none') return { type: 'none' }
    if (raw === 'required' || raw === 'any') return { type: 'any' }
    throw new CanonicalProtocolError(
      400,
      'invalid_request_error',
      `unsupported tool_choice: ${raw}`,
    )
  }
  if (isPlainObject(raw)) {
    if (raw.type === 'function') {
      const fn = isPlainObject(raw.function) ? raw.function : raw
      if (typeof fn.name === 'string' && fn.name) {
        return { type: 'tool', name: fn.name }
      }
    }
    if (raw.type === 'auto' || raw.type === 'none' || raw.type === 'any') {
      return { type: raw.type }
    }
    if (raw.type === 'tool' && typeof raw.name === 'string' && raw.name) {
      return { type: 'tool', name: raw.name }
    }
  }
  throw new CanonicalProtocolError(400, 'invalid_request_error', 'invalid tool_choice')
}

function decodeOpenAiTools(raw: unknown): CanonicalTool[] {
  if (!Array.isArray(raw)) return []
  const tools: CanonicalTool[] = []
  for (const item of raw) {
    if (!isPlainObject(item)) continue
    if (item.type === 'function' && isPlainObject(item.function)) {
      const fn = item.function
      if (typeof fn.name !== 'string' || !fn.name) continue
      tools.push({
        name: fn.name,
        ...(typeof fn.description === 'string' ? { description: fn.description } : {}),
        inputSchema: isPlainObject(fn.parameters)
          ? fn.parameters
          : { type: 'object', properties: {} },
      })
    } else if (typeof item.name === 'string' && item.name) {
      tools.push({
        name: item.name,
        ...(typeof item.description === 'string' ? { description: item.description } : {}),
        inputSchema: isPlainObject(item.parameters)
          ? item.parameters
          : isPlainObject(item.input_schema)
            ? item.input_schema
            : { type: 'object', properties: {} },
      })
    }
  }
  return tools
}

function decodeOpenAiContentParts(raw: unknown): CanonicalContentPart[] {
  if (typeof raw === 'string') {
    return raw.length > 0 ? [{ type: 'text', text: raw }] : []
  }
  if (!Array.isArray(raw)) return []
  const parts: CanonicalContentPart[] = []
  for (const item of raw) {
    if (typeof item === 'string') {
      if (item.length > 0) parts.push({ type: 'text', text: item })
      continue
    }
    if (!isPlainObject(item)) continue
    const type = item.type
    if (type === 'text' || type === 'input_text' || type === 'output_text') {
      if (typeof item.text === 'string' && item.text.length > 0) {
        parts.push({ type: 'text', text: item.text })
      }
    } else if (type === 'refusal' && typeof item.refusal === 'string' && item.refusal.length > 0) {
      parts.push({ type: 'text', text: item.refusal })
    } else if (type === 'image_url' || type === 'input_image') {
      const imageVal = item.image_url
      const url =
        typeof imageVal === 'string'
          ? imageVal
          : isPlainObject(imageVal) && typeof imageVal.url === 'string'
            ? imageVal.url
            : typeof item.url === 'string'
              ? item.url
              : ''
      if (url) parts.push(parseImageUrlOrDataUri(url))
    } else if (type === 'image' && isPlainObject(item.source)) {
      const src = item.source
      if (
        src.type === 'base64' &&
        typeof src.media_type === 'string' &&
        typeof src.data === 'string'
      ) {
        parts.push({ type: 'image', mediaType: src.media_type, data: src.data })
      } else if (src.type === 'url' && typeof src.url === 'string' && src.url) {
        parts.push({ type: 'image_url', url: src.url })
      }
    } else if (type === 'thinking' && typeof item.thinking === 'string') {
      parts.push({
        type: 'thinking',
        text: item.thinking,
        ...(typeof item.signature === 'string' ? { signature: item.signature } : {}),
      })
    }
  }
  return parts
}

function decodeOpenAiResponseFormat(raw: unknown): CanonicalRequest['responseFormat'] | undefined {
  if (!isPlainObject(raw)) return undefined
  if (raw.type === 'text') return { type: 'text' }
  if (raw.type === 'json_object') return { type: 'json_object' }
  if (raw.type === 'json_schema') {
    const inner = isPlainObject(raw.json_schema) ? raw.json_schema : raw
    return {
      type: 'json_schema',
      ...(typeof inner.name === 'string' ? { name: inner.name } : {}),
      ...(isPlainObject(inner.schema) ? { schema: inner.schema } : {}),
    }
  }
  return undefined
}

export function decodeOpenAiChatRequest(body: Record<string, unknown>): CanonicalRequest {
  const obj = asObject(body, 'body')
  if (typeof obj.model !== 'string' || !obj.model.trim()) {
    throw new CanonicalProtocolError(400, 'invalid_request_error', 'model is required')
  }
  if (!Array.isArray(obj.messages) || obj.messages.length === 0) {
    throw new CanonicalProtocolError(
      400,
      'invalid_request_error',
      'messages must be a non-empty array',
    )
  }

  const system: string[] = []
  const messages: CanonicalMessage[] = []
  const toolIdToName = new Map<string, string>()

  for (const rawMsg of obj.messages) {
    const msg = asObject(rawMsg, 'messages[]')
    const role = msg.role
    if (role === 'system' || role === 'developer') {
      system.push(...extractTextFromStringOrBlocks(msg.content))
      continue
    }
    if (role === 'user') {
      const parts = decodeOpenAiContentParts(msg.content)
      if (parts.length > 0) {
        pushCanonicalMessage(messages, 'user', parts)
      } else if (typeof msg.content === 'string') {
        pushCanonicalMessage(messages, 'user', [{ type: 'text', text: '' }])
      }
      continue
    }
    if (role === 'assistant') {
      const parts: CanonicalContentPart[] = []
      const reasoning =
        typeof msg.reasoning_content === 'string'
          ? msg.reasoning_content
          : typeof msg.reasoning === 'string'
            ? msg.reasoning
            : undefined
      if (reasoning) {
        parts.push({ type: 'thinking', text: reasoning })
      }
      parts.push(...decodeOpenAiContentParts(msg.content))
      if (Array.isArray(msg.tool_calls)) {
        for (let i = 0; i < msg.tool_calls.length; i++) {
          const tc = asObject(msg.tool_calls[i], 'tool_calls[]')
          const fn = isPlainObject(tc.function) ? tc.function : tc
          const name = typeof fn.name === 'string' ? fn.name : ''
          if (!name) {
            throw new CanonicalProtocolError(
              400,
              'invalid_request_error',
              'assistant tool_call is missing function.name',
            )
          }
          const id = typeof tc.id === 'string' && tc.id ? tc.id : `call_${messages.length}_${i}`
          toolIdToName.set(id, name)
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
          parts.push({
            type: 'tool_use',
            id,
            name,
            input: parseJsonObjectSafe(fn.arguments),
            ...(thoughtSignature ? { thoughtSignature } : {}),
          })
        }
      }
      pushCanonicalMessage(messages, 'assistant', parts)
      continue
    }
    if (role === 'tool') {
      const toolUseId =
        typeof msg.tool_call_id === 'string' && msg.tool_call_id
          ? msg.tool_call_id
          : typeof msg.id === 'string' && msg.id
            ? msg.id
            : ''
      if (!toolUseId) {
        throw new CanonicalProtocolError(
          400,
          'invalid_request_error',
          'tool message requires tool_call_id',
        )
      }
      const name = typeof msg.name === 'string' && msg.name ? msg.name : toolIdToName.get(toolUseId)
      const content =
        typeof msg.content === 'string'
          ? msg.content
          : Array.isArray(msg.content)
            ? decodeOpenAiContentParts(msg.content)
            : msg.content === null || msg.content === undefined
              ? ''
              : JSON.stringify(msg.content)
      const part: CanonicalContentPart = {
        type: 'tool_result',
        toolUseId,
        ...(name ? { name } : {}),
        content,
      }
      // Group consecutive tool results into the same user message for turn alternation compatibility.
      const prev = messages.at(-1)
      const merge = prev?.role === 'user' && prev.content.every((p) => p.type === 'tool_result')
      pushCanonicalMessage(messages, 'user', [part], merge)
      continue
    }
    throw new CanonicalProtocolError(
      400,
      'invalid_request_error',
      `unsupported message role: ${String(role)}`,
    )
  }

  const maxTokens = positiveInt(obj.max_completion_tokens) ?? positiveInt(obj.max_tokens)
  const temperature = finiteNumber(obj.temperature)
  const topP = finiteNumber(obj.top_p)
  const stopSequences =
    typeof obj.stop === 'string'
      ? [obj.stop]
      : Array.isArray(obj.stop)
        ? obj.stop.filter((s): s is string => typeof s === 'string')
        : undefined

  let thinking: CanonicalThinkingConfig | undefined
  const rawEffort =
    obj.reasoning_effort ?? (isPlainObject(obj.reasoning) ? obj.reasoning.effort : undefined)
  if (typeof rawEffort === 'string') {
    if (rawEffort.trim().toLowerCase() === 'none') {
      thinking = { enabled: false }
    } else {
      const effort = normalizeThinkingEffort(rawEffort)
      if (effort) thinking = { enabled: true, effort }
    }
  }

  const tools = decodeOpenAiTools(obj.tools)
  const toolChoice = decodeOpenAiToolChoice(obj.tool_choice)
  const responseFormat = decodeOpenAiResponseFormat(obj.response_format)
  const streamIncludeUsage =
    isPlainObject(obj.stream_options) && obj.stream_options.include_usage === true
      ? true
      : undefined

  return {
    model: obj.model.trim(),
    system,
    messages,
    tools,
    ...(toolChoice ? { toolChoice } : {}),
    stream: obj.stream === true,
    ...(maxTokens !== undefined ? { maxTokens } : {}),
    ...(temperature !== undefined ? { temperature } : {}),
    ...(topP !== undefined ? { topP } : {}),
    ...(stopSequences && stopSequences.length > 0 ? { stopSequences } : {}),
    ...(thinking ? { thinking } : {}),
    ...(responseFormat ? { responseFormat } : {}),
    ...(streamIncludeUsage !== undefined ? { streamIncludeUsage } : {}),
  }
}

export function decodeOpenAiResponsesRequest(body: Record<string, unknown>): CanonicalRequest {
  const obj = asObject(body, 'body')
  if (typeof obj.model !== 'string' || !obj.model.trim()) {
    throw new CanonicalProtocolError(400, 'invalid_request_error', 'model is required')
  }

  const system: string[] = []
  if (typeof obj.instructions === 'string' && obj.instructions.length > 0) {
    system.push(obj.instructions)
  }

  const messages: CanonicalMessage[] = []
  const toolIdToName = new Map<string, string>()

  if (typeof obj.input === 'string') {
    messages.push({ role: 'user', content: [{ type: 'text', text: obj.input }] })
  } else if (Array.isArray(obj.input)) {
    for (let i = 0; i < obj.input.length; i++) {
      const rawItem = obj.input[i]
      if (typeof rawItem === 'string') {
        pushCanonicalMessage(messages, 'user', [{ type: 'text', text: rawItem }])
        continue
      }
      const item = asObject(rawItem, `input[${i}]`)
      if (item.type === 'function_call') {
        const name = typeof item.name === 'string' ? item.name : ''
        if (!name) {
          throw new CanonicalProtocolError(
            400,
            'invalid_request_error',
            'function_call item requires name',
          )
        }
        const id =
          typeof item.call_id === 'string' && item.call_id
            ? item.call_id
            : typeof item.id === 'string' && item.id
              ? item.id
              : `call_resp_${i}`
        toolIdToName.set(id, name)
        pushCanonicalMessage(
          messages,
          'assistant',
          [
            {
              type: 'tool_use',
              id,
              name,
              input: parseJsonObjectSafe(item.arguments),
            },
          ],
          true,
        )
        continue
      }
      if (item.type === 'function_call_output') {
        const toolUseId =
          typeof item.call_id === 'string' && item.call_id
            ? item.call_id
            : typeof item.id === 'string' && item.id
              ? item.id
              : ''
        if (!toolUseId) {
          throw new CanonicalProtocolError(
            400,
            'invalid_request_error',
            'function_call_output item requires call_id',
          )
        }
        const name = toolIdToName.get(toolUseId)
        const content =
          typeof item.output === 'string'
            ? item.output
            : Array.isArray(item.output)
              ? decodeOpenAiContentParts(item.output)
              : item.output === null || item.output === undefined
                ? ''
                : JSON.stringify(item.output)
        const prev = messages.at(-1)
        const merge = prev?.role === 'user' && prev.content.every((p) => p.type === 'tool_result')
        pushCanonicalMessage(
          messages,
          'user',
          [
            {
              type: 'tool_result',
              toolUseId,
              ...(name ? { name } : {}),
              content,
            },
          ],
          merge,
        )
        continue
      }
      if (item.type === 'reasoning') {
        const texts = [
          ...extractTextFromStringOrBlocks(item.summary),
          ...extractTextFromStringOrBlocks(item.content),
        ]
        if (texts.length > 0) {
          pushCanonicalMessage(
            messages,
            'assistant',
            [{ type: 'thinking', text: texts.join('\n') }],
            true,
          )
        }
        continue
      }
      const role = item.role
      if (role === 'system' || role === 'developer') {
        system.push(...extractTextFromStringOrBlocks(item.content))
        continue
      }
      if (role === 'user' || role === 'assistant') {
        const parts = decodeOpenAiContentParts(item.content)
        if (parts.length > 0) {
          pushCanonicalMessage(messages, role, parts)
        } else if (typeof item.content === 'string') {
          pushCanonicalMessage(messages, role, [{ type: 'text', text: '' }])
        }
        continue
      }
      throw new CanonicalProtocolError(
        400,
        'invalid_request_error',
        `unsupported responses input item: ${String(item.type ?? item.role)}`,
      )
    }
  } else {
    throw new CanonicalProtocolError(
      400,
      'invalid_request_error',
      'input must be a string or array',
    )
  }

  const tools = decodeOpenAiTools(obj.tools)
  const toolChoice = decodeOpenAiToolChoice(obj.tool_choice)
  const maxTokens = positiveInt(obj.max_output_tokens)
  const temperature = finiteNumber(obj.temperature)
  const topP = finiteNumber(obj.top_p)

  let thinking: CanonicalThinkingConfig | undefined
  if (isPlainObject(obj.reasoning)) {
    const rawEffort = obj.reasoning.effort
    if (typeof rawEffort === 'string') {
      if (rawEffort.trim().toLowerCase() === 'none') {
        thinking = { enabled: false }
      } else {
        const effort = normalizeThinkingEffort(rawEffort)
        if (effort) thinking = { enabled: true, effort }
      }
    }
  }

  let responseFormat: CanonicalRequest['responseFormat'] | undefined
  if (isPlainObject(obj.text) && isPlainObject(obj.text.format)) {
    responseFormat = decodeOpenAiResponseFormat(obj.text.format)
  }

  return {
    model: obj.model.trim(),
    system,
    messages,
    tools,
    ...(toolChoice ? { toolChoice } : {}),
    stream: obj.stream === true,
    ...(maxTokens !== undefined ? { maxTokens } : {}),
    ...(temperature !== undefined ? { temperature } : {}),
    ...(topP !== undefined ? { topP } : {}),
    ...(thinking ? { thinking } : {}),
    ...(responseFormat ? { responseFormat } : {}),
  }
}

function decodeAnthropicBlocks(
  raw: unknown,
  toolIdToName: Map<string, string>,
): CanonicalContentPart[] {
  if (typeof raw === 'string') {
    return raw.length > 0 ? [{ type: 'text', text: raw }] : []
  }
  if (!Array.isArray(raw)) return []
  const parts: CanonicalContentPart[] = []
  for (const item of raw) {
    if (!isPlainObject(item)) continue
    const type = item.type
    if (type === 'text') {
      if (typeof item.text === 'string' && item.text.length > 0) {
        parts.push({ type: 'text', text: item.text })
      }
    } else if (type === 'thinking') {
      const text =
        typeof item.thinking === 'string'
          ? item.thinking
          : typeof item.text === 'string'
            ? item.text
            : ''
      const signature = typeof item.signature === 'string' ? item.signature : undefined
      if (text || signature) {
        parts.push({
          type: 'thinking',
          text,
          ...(signature ? { signature } : {}),
        })
      }
    } else if (type === 'redacted_thinking') {
      // Opaque redacted thinking blocks are intentionally omitted from portable IR.
    } else if (type === 'image') {
      const src = asObject(item.source, 'image.source')
      if (
        src.type === 'base64' &&
        typeof src.media_type === 'string' &&
        typeof src.data === 'string'
      ) {
        parts.push({ type: 'image', mediaType: src.media_type, data: src.data })
      } else if (src.type === 'url' && typeof src.url === 'string' && src.url) {
        parts.push({ type: 'image_url', url: src.url })
      } else {
        throw new CanonicalProtocolError(400, 'invalid_request_error', 'invalid image source')
      }
    } else if (type === 'tool_use') {
      if (typeof item.id !== 'string' || !item.id || typeof item.name !== 'string' || !item.name) {
        throw new CanonicalProtocolError(
          400,
          'invalid_request_error',
          'tool_use requires string id and name',
        )
      }
      toolIdToName.set(item.id, item.name)
      const thoughtSignature =
        typeof item.thoughtSignature === 'string'
          ? item.thoughtSignature
          : typeof item.thought_signature === 'string'
            ? item.thought_signature
            : undefined
      parts.push({
        type: 'tool_use',
        id: item.id,
        name: item.name,
        input: parseJsonObjectSafe(item.input),
        ...(thoughtSignature ? { thoughtSignature } : {}),
      })
    } else if (type === 'tool_result') {
      if (typeof item.tool_use_id !== 'string' || !item.tool_use_id) {
        throw new CanonicalProtocolError(
          400,
          'invalid_request_error',
          'tool_result requires tool_use_id',
        )
      }
      const name =
        typeof item.name === 'string' && item.name ? item.name : toolIdToName.get(item.tool_use_id)
      const content =
        item.content === undefined || item.content === null
          ? ''
          : typeof item.content === 'string'
            ? item.content
            : decodeAnthropicBlocks(item.content, toolIdToName)
      parts.push({
        type: 'tool_result',
        toolUseId: item.tool_use_id,
        ...(name ? { name } : {}),
        content,
        ...(item.is_error === true ? { isError: true } : {}),
      })
    }
  }
  return parts
}

export function decodeAnthropicRequest(body: Record<string, unknown>): CanonicalRequest {
  const obj = asObject(body, 'body')
  if (typeof obj.model !== 'string' || !obj.model.trim()) {
    throw new CanonicalProtocolError(400, 'invalid_request_error', 'model is required')
  }
  if (!Array.isArray(obj.messages) || obj.messages.length === 0) {
    throw new CanonicalProtocolError(
      400,
      'invalid_request_error',
      'messages must be a non-empty array',
    )
  }

  const system: string[] = extractTextFromStringOrBlocks(obj.system)
  const messages: CanonicalMessage[] = []
  const toolIdToName = new Map<string, string>()

  for (const rawMsg of obj.messages) {
    const msg = asObject(rawMsg, 'messages[]')
    if (msg.role === 'system') {
      system.push(...extractTextFromStringOrBlocks(msg.content))
      continue
    }
    if (msg.role !== 'user' && msg.role !== 'assistant') {
      throw new CanonicalProtocolError(
        400,
        'invalid_request_error',
        `unsupported message role: ${String(msg.role)}`,
      )
    }
    const parts = decodeAnthropicBlocks(msg.content, toolIdToName)
    if (parts.length > 0) {
      pushCanonicalMessage(messages, msg.role, parts)
    } else if (typeof msg.content === 'string') {
      pushCanonicalMessage(messages, msg.role, [{ type: 'text', text: '' }])
    }
  }

  const tools: CanonicalTool[] = []
  if (Array.isArray(obj.tools)) {
    for (const rawTool of obj.tools) {
      if (!isPlainObject(rawTool)) continue
      if (typeof rawTool.name !== 'string' || !rawTool.name) continue
      if (!isPlainObject(rawTool.input_schema) && !isPlainObject(rawTool.parameters)) continue
      tools.push({
        name: rawTool.name,
        ...(typeof rawTool.description === 'string' ? { description: rawTool.description } : {}),
        inputSchema: isPlainObject(rawTool.input_schema)
          ? rawTool.input_schema
          : (rawTool.parameters as Obj),
      })
    }
  }

  let toolChoice: CanonicalToolChoice | undefined
  if (isPlainObject(obj.tool_choice)) {
    const tc = obj.tool_choice
    if (tc.type === 'auto' || tc.type === 'none' || tc.type === 'any') {
      toolChoice = { type: tc.type }
    } else if (tc.type === 'tool' && typeof tc.name === 'string' && tc.name) {
      toolChoice = { type: 'tool', name: tc.name }
    } else {
      throw new CanonicalProtocolError(400, 'invalid_request_error', 'invalid tool_choice')
    }
  }

  let thinking: CanonicalThinkingConfig | undefined
  if (isPlainObject(obj.thinking)) {
    const t = obj.thinking
    if (t.type === 'disabled') {
      thinking = { enabled: false }
    } else if (t.type === 'enabled' || t.type === 'adaptive') {
      const budgetTokens = positiveInt(t.budget_tokens)
      thinking = {
        enabled: true,
        ...(budgetTokens !== undefined ? { budgetTokens } : {}),
      }
    }
  }
  if (isPlainObject(obj.output_config)) {
    const effort = normalizeThinkingEffort(obj.output_config.effort)
    if (effort) {
      if (thinking) {
        thinking = { ...thinking, effort }
      } else {
        thinking = { enabled: true, effort }
      }
    }
  }

  const maxTokens = positiveInt(obj.max_tokens)
  const temperature = finiteNumber(obj.temperature)
  const topP = finiteNumber(obj.top_p)
  const stopSequences = Array.isArray(obj.stop_sequences)
    ? obj.stop_sequences.filter((s): s is string => typeof s === 'string')
    : undefined

  return {
    model: obj.model.trim(),
    system,
    messages,
    tools,
    ...(toolChoice ? { toolChoice } : {}),
    stream: obj.stream === true,
    ...(maxTokens !== undefined ? { maxTokens } : {}),
    ...(temperature !== undefined ? { temperature } : {}),
    ...(topP !== undefined ? { topP } : {}),
    ...(stopSequences && stopSequences.length > 0 ? { stopSequences } : {}),
    ...(thinking ? { thinking } : {}),
  }
}

function extractGeminiSystemText(raw: unknown): string[] {
  if (typeof raw === 'string') return raw.length > 0 ? [raw] : []
  if (!isPlainObject(raw)) return []
  if (typeof raw.text === 'string' && raw.text.length > 0) return [raw.text]
  if (Array.isArray(raw.parts)) {
    const out: string[] = []
    for (const part of raw.parts) {
      if (isPlainObject(part) && typeof part.text === 'string' && part.text.length > 0) {
        out.push(part.text)
      }
    }
    return out
  }
  return []
}

function decodeGeminiFunctionResponseContent(response: unknown): {
  content: string
  isError: boolean
} {
  if (typeof response === 'string') return { content: response, isError: false }
  if (!isPlainObject(response)) {
    return {
      content: response === undefined || response === null ? '' : JSON.stringify(response),
      isError: false,
    }
  }
  if ('error' in response && response.error !== undefined) {
    const err = response.error
    return {
      content: typeof err === 'string' ? err : JSON.stringify(err),
      isError: true,
    }
  }
  if (typeof response.output === 'string' && Object.keys(response).length === 1) {
    return { content: response.output, isError: false }
  }
  if (typeof response.result === 'string' && Object.keys(response).length === 1) {
    return { content: response.result, isError: false }
  }
  return { content: JSON.stringify(response), isError: false }
}

export function decodeGeminiRequest(
  body: Record<string, unknown>,
  model: string,
  stream: boolean,
): CanonicalRequest {
  const obj = asObject(body, 'body')
  if (typeof model !== 'string' || !model.trim()) {
    throw new CanonicalProtocolError(400, 'invalid_request_error', 'model is required')
  }

  const system: string[] = [
    ...extractGeminiSystemText(obj.systemInstruction),
    ...extractGeminiSystemText(obj.system_instruction),
  ]

  const rawContents = obj.contents
  if (!Array.isArray(rawContents) || rawContents.length === 0) {
    throw new CanonicalProtocolError(
      400,
      'invalid_request_error',
      'contents must be a non-empty array',
    )
  }

  const messages: CanonicalMessage[] = []
  const pendingIdsByName = new Map<string, string[]>()
  let callSeq = 0

  for (let i = 0; i < rawContents.length; i++) {
    const entry = asObject(rawContents[i], `contents[${i}]`)
    const rawRole = typeof entry.role === 'string' ? entry.role.toLowerCase() : 'user'
    if (rawRole === 'system') {
      system.push(...extractGeminiSystemText(entry))
      continue
    }
    const role: 'user' | 'assistant' =
      rawRole === 'model' || rawRole === 'assistant' ? 'assistant' : 'user'
    const rawParts = Array.isArray(entry.parts) ? entry.parts : []
    const parts: CanonicalContentPart[] = []

    for (const rawPart of rawParts) {
      if (!isPlainObject(rawPart)) continue
      const thoughtSig =
        typeof rawPart.thoughtSignature === 'string'
          ? rawPart.thoughtSignature
          : typeof rawPart.thought_signature === 'string'
            ? rawPart.thought_signature
            : undefined

      if (rawPart.thought === true && typeof rawPart.text === 'string') {
        parts.push({
          type: 'thinking',
          text: rawPart.text,
          ...(thoughtSig ? { signature: thoughtSig } : {}),
        })
        continue
      }

      if (typeof rawPart.text === 'string') {
        if (rawPart.text.length > 0) {
          parts.push({ type: 'text', text: rawPart.text })
        }
        continue
      }

      const inlineData = isPlainObject(rawPart.inlineData)
        ? rawPart.inlineData
        : isPlainObject(rawPart.inline_data)
          ? rawPart.inline_data
          : undefined
      if (inlineData) {
        const mimeType =
          typeof inlineData.mimeType === 'string'
            ? inlineData.mimeType
            : typeof inlineData.mime_type === 'string'
              ? inlineData.mime_type
              : 'application/octet-stream'
        const data = typeof inlineData.data === 'string' ? inlineData.data : ''
        if (data) {
          parts.push({ type: 'image', mediaType: mimeType, data })
        }
        continue
      }

      const fileData = isPlainObject(rawPart.fileData)
        ? rawPart.fileData
        : isPlainObject(rawPart.file_data)
          ? rawPart.file_data
          : undefined
      if (fileData) {
        const uri =
          typeof fileData.fileUri === 'string'
            ? fileData.fileUri
            : typeof fileData.file_uri === 'string'
              ? fileData.file_uri
              : ''
        if (uri) {
          parts.push({ type: 'image_url', url: uri })
        }
        continue
      }

      const functionCall = isPlainObject(rawPart.functionCall)
        ? rawPart.functionCall
        : isPlainObject(rawPart.function_call)
          ? rawPart.function_call
          : undefined
      if (functionCall) {
        const name = typeof functionCall.name === 'string' ? functionCall.name : ''
        if (!name) {
          throw new CanonicalProtocolError(
            400,
            'invalid_request_error',
            'functionCall requires name',
          )
        }
        const id =
          typeof functionCall.id === 'string' && functionCall.id
            ? functionCall.id
            : `call_gemini_${++callSeq}`
        const queue = pendingIdsByName.get(name) ?? []
        queue.push(id)
        pendingIdsByName.set(name, queue)
        parts.push({
          type: 'tool_use',
          id,
          name,
          input: parseJsonObjectSafe(functionCall.args),
          ...(thoughtSig ? { thoughtSignature: thoughtSig } : {}),
        })
        continue
      }

      const functionResponse = isPlainObject(rawPart.functionResponse)
        ? rawPart.functionResponse
        : isPlainObject(rawPart.function_response)
          ? rawPart.function_response
          : undefined
      if (functionResponse) {
        const name = typeof functionResponse.name === 'string' ? functionResponse.name : ''
        const explicitId =
          typeof functionResponse.id === 'string' && functionResponse.id
            ? functionResponse.id
            : undefined
        const matchedId =
          explicitId ?? pendingIdsByName.get(name)?.shift() ?? `call_gemini_${name || ++callSeq}`
        const { content, isError } = decodeGeminiFunctionResponseContent(functionResponse.response)
        parts.push({
          type: 'tool_result',
          toolUseId: matchedId,
          ...(name ? { name } : {}),
          content,
          ...(isError ? { isError: true } : {}),
        })
      }
    }

    pushCanonicalMessage(messages, role, parts)
  }

  const tools: CanonicalTool[] = []
  if (Array.isArray(obj.tools)) {
    for (const toolGroup of obj.tools) {
      if (!isPlainObject(toolGroup)) continue
      const decls = Array.isArray(toolGroup.functionDeclarations)
        ? toolGroup.functionDeclarations
        : Array.isArray(toolGroup.function_declarations)
          ? toolGroup.function_declarations
          : []
      for (const decl of decls) {
        if (!isPlainObject(decl) || typeof decl.name !== 'string' || !decl.name) continue
        const schema = isPlainObject(decl.parametersJsonSchema)
          ? decl.parametersJsonSchema
          : isPlainObject(decl.parameters_json_schema)
            ? decl.parameters_json_schema
            : isPlainObject(decl.parameters)
              ? decl.parameters
              : { type: 'object', properties: {} }
        tools.push({
          name: decl.name,
          ...(typeof decl.description === 'string' ? { description: decl.description } : {}),
          inputSchema: schema,
        })
      }
    }
  }

  let toolChoice: CanonicalToolChoice | undefined
  const toolConfig = isPlainObject(obj.toolConfig)
    ? obj.toolConfig
    : isPlainObject(obj.tool_config)
      ? obj.tool_config
      : undefined
  if (toolConfig) {
    const fc = isPlainObject(toolConfig.functionCallingConfig)
      ? toolConfig.functionCallingConfig
      : isPlainObject(toolConfig.function_calling_config)
        ? toolConfig.function_calling_config
        : undefined
    if (fc) {
      const mode = typeof fc.mode === 'string' ? fc.mode.toUpperCase() : ''
      const allowed = Array.isArray(fc.allowedFunctionNames)
        ? fc.allowedFunctionNames.filter((n): n is string => typeof n === 'string' && n.length > 0)
        : Array.isArray(fc.allowed_function_names)
          ? fc.allowed_function_names.filter(
              (n): n is string => typeof n === 'string' && n.length > 0,
            )
          : []
      if (mode === 'AUTO') toolChoice = { type: 'auto' }
      else if (mode === 'NONE') toolChoice = { type: 'none' }
      else if (mode === 'ANY') {
        toolChoice = allowed.length === 1 ? { type: 'tool', name: allowed[0] } : { type: 'any' }
      }
    }
  }

  const genCfg = isPlainObject(obj.generationConfig)
    ? obj.generationConfig
    : isPlainObject(obj.generation_config)
      ? obj.generation_config
      : undefined

  const maxTokens = genCfg
    ? positiveInt(genCfg.maxOutputTokens ?? genCfg.max_output_tokens)
    : undefined
  const temperature = genCfg ? finiteNumber(genCfg.temperature) : undefined
  const topP = genCfg ? finiteNumber(genCfg.topP ?? genCfg.top_p) : undefined
  const rawStops = genCfg ? (genCfg.stopSequences ?? genCfg.stop_sequences) : undefined
  const stopSequences = Array.isArray(rawStops)
    ? rawStops.filter((s): s is string => typeof s === 'string')
    : undefined

  let thinking: CanonicalThinkingConfig | undefined
  const thinkingCfg = genCfg
    ? isPlainObject(genCfg.thinkingConfig)
      ? genCfg.thinkingConfig
      : isPlainObject(genCfg.thinking_config)
        ? genCfg.thinking_config
        : undefined
    : undefined
  if (thinkingCfg) {
    const rawLevel = thinkingCfg.thinkingLevel ?? thinkingCfg.thinking_level
    const rawBudget = thinkingCfg.thinkingBudget ?? thinkingCfg.thinking_budget
    const effort = normalizeThinkingEffort(rawLevel)
    if (typeof rawBudget === 'number' && Number.isFinite(rawBudget)) {
      if (rawBudget <= 0) {
        thinking = { enabled: false, budgetTokens: 0 }
      } else {
        thinking = {
          enabled: true,
          budgetTokens: Math.floor(rawBudget),
          ...(effort ? { effort } : {}),
        }
      }
    } else if (effort) {
      thinking = { enabled: true, effort }
    } else if (thinkingCfg.includeThoughts === true || thinkingCfg.include_thoughts === true) {
      thinking = { enabled: true }
    }
  }

  let responseFormat: CanonicalRequest['responseFormat'] | undefined
  if (genCfg) {
    const mime = genCfg.responseMimeType ?? genCfg.response_mime_type
    const schema = isPlainObject(genCfg.responseSchema)
      ? genCfg.responseSchema
      : isPlainObject(genCfg.response_schema)
        ? genCfg.response_schema
        : isPlainObject(genCfg.responseJsonSchema)
          ? genCfg.responseJsonSchema
          : undefined
    if (mime === 'application/json') {
      responseFormat = schema ? { type: 'json_schema', schema } : { type: 'json_object' }
    }
  }

  return {
    model: model.trim(),
    system,
    messages,
    tools,
    ...(toolChoice ? { toolChoice } : {}),
    stream,
    ...(maxTokens !== undefined ? { maxTokens } : {}),
    ...(temperature !== undefined ? { temperature } : {}),
    ...(topP !== undefined ? { topP } : {}),
    ...(stopSequences && stopSequences.length > 0 ? { stopSequences } : {}),
    ...(thinking ? { thinking } : {}),
    ...(responseFormat ? { responseFormat } : {}),
  }
}

/**
 * Truncates a string to at most `maxBytes` UTF-8 bytes without ever splitting
 * a multi-byte UTF-8 character sequence.
 */
function truncateUtf8Safe(text: string, maxBytes: number): { text: string; truncated: boolean } {
  const buf = Buffer.from(text, 'utf8')
  if (buf.length <= maxBytes) {
    return { text, truncated: false }
  }
  if (maxBytes <= 0) {
    return { text: '', truncated: buf.length > 0 }
  }
  let end = maxBytes
  // If the byte at `end` is a UTF-8 continuation byte (10xxxxxx), walk backwards
  // to the leading byte of the split codepoint and exclude it completely.
  if (end < buf.length && (buf[end] & 0xc0) === 0x80) {
    while (end > 0 && (buf[end] & 0xc0) === 0x80) {
      end--
    }
  }
  return {
    text: buf.subarray(0, end).toString('utf8'),
    truncated: true,
  }
}

function extractUserTextFromParts(content: unknown): string | null {
  if (typeof content === 'string') return content
  if (!Array.isArray(content)) return null
  const pieces: string[] = []
  for (const part of content) {
    if (typeof part === 'string') {
      pieces.push(part)
    } else if (isPlainObject(part)) {
      if (part.thought === true) continue
      if (typeof part.text === 'string') pieces.push(part.text)
    }
  }
  return pieces.length > 0 ? pieces.join('\n') : null
}

export function extractAuditSummary(
  protocol: ExternalProtocol,
  body: Record<string, unknown>,
  maxBytes = 1024,
): {
  lastUserMessage: { text: string | null; truncated: boolean }
  messageCount: number
  toolCount: number
  stream: boolean
} {
  if (!isPlainObject(body)) {
    return {
      lastUserMessage: { text: null, truncated: false },
      messageCount: 0,
      toolCount: 0,
      stream: false,
    }
  }

  const stream = body.stream === true
  let messageCount = 0
  let toolCount = 0
  let rawLastUserText: string | null = null

  if (protocol === 'openai_chat' || protocol === 'anthropic') {
    const messages = Array.isArray(body.messages) ? body.messages : []
    messageCount = messages.length
    toolCount = Array.isArray(body.tools) ? body.tools.length : 0
    for (let i = messages.length - 1; i >= 0; i--) {
      const m = messages[i]
      if (!isPlainObject(m) || m.role !== 'user') continue
      const text = extractUserTextFromParts(m.content)
      if (text !== null) {
        rawLastUserText = text
        break
      }
    }
  } else if (protocol === 'openai_responses') {
    toolCount = Array.isArray(body.tools) ? body.tools.length : 0
    if (typeof body.input === 'string') {
      messageCount = 1
      rawLastUserText = body.input
    } else if (Array.isArray(body.input)) {
      messageCount = body.input.length
      for (let i = body.input.length - 1; i >= 0; i--) {
        const item = body.input[i]
        if (typeof item === 'string') {
          rawLastUserText = item
          break
        }
        if (isPlainObject(item) && item.role === 'user') {
          const text = extractUserTextFromParts(item.content)
          if (text !== null) {
            rawLastUserText = text
            break
          }
        }
      }
    }
  } else if (protocol === 'gemini') {
    const contents = Array.isArray(body.contents) ? body.contents : []
    messageCount = contents.length
    if (Array.isArray(body.tools)) {
      for (const group of body.tools) {
        if (!isPlainObject(group)) continue
        const decls = Array.isArray(group.functionDeclarations)
          ? group.functionDeclarations
          : Array.isArray(group.function_declarations)
            ? group.function_declarations
            : []
        toolCount += decls.length
      }
    }
    for (let i = contents.length - 1; i >= 0; i--) {
      const entry = contents[i]
      if (!isPlainObject(entry)) continue
      const role = typeof entry.role === 'string' ? entry.role.toLowerCase() : 'user'
      if (role !== 'user') continue
      const text = extractUserTextFromParts(entry.parts)
      if (text !== null) {
        rawLastUserText = text
        break
      }
    }
  }

  if (rawLastUserText === null) {
    return {
      lastUserMessage: { text: null, truncated: false },
      messageCount,
      toolCount,
      stream,
    }
  }

  return {
    lastUserMessage: truncateUtf8Safe(rawLastUserText, maxBytes),
    messageCount,
    toolCount,
    stream,
  }
}

function estimateTextTokens(text: string): number {
  if (!text) return 0
  let ascii = 0
  let nonAscii = 0
  for (let i = 0; i < text.length; i++) {
    if (text.charCodeAt(i) < 128) ascii++
    else nonAscii++
  }
  return Math.ceil(ascii / 4 + nonAscii / 1.5)
}

function estimatePartsTokens(parts: CanonicalContentPart[]): number {
  let total = 0
  for (const part of parts) {
    switch (part.type) {
      case 'text':
        total += estimateTextTokens(part.text)
        break
      case 'thinking':
        total += estimateTextTokens(part.text)
        break
      case 'image':
      case 'image_url':
        total += 258
        break
      case 'tool_use':
        total += 8 + estimateTextTokens(part.name) + estimateTextTokens(JSON.stringify(part.input))
        break
      case 'tool_result':
        total += 6 + (part.name ? estimateTextTokens(part.name) : 0)
        if (typeof part.content === 'string') {
          total += estimateTextTokens(part.content)
        } else {
          total += estimatePartsTokens(part.content)
        }
        break
    }
  }
  return total
}

export function estimateCanonicalInputTokens(req: CanonicalRequest): number {
  let tokens = 3 // base framing overhead
  for (const sys of req.system) {
    tokens += 4 + estimateTextTokens(sys)
  }
  for (const msg of req.messages) {
    tokens += 4 + estimatePartsTokens(msg.content)
  }
  for (const tool of req.tools) {
    tokens +=
      12 +
      estimateTextTokens(tool.name) +
      (tool.description ? estimateTextTokens(tool.description) : 0) +
      estimateTextTokens(JSON.stringify(tool.inputSchema))
  }
  return Math.max(1, tokens)
}
