import { randomUUID } from 'node:crypto'
import type {
  CanonicalContentPart,
  CanonicalRequest,
  CanonicalThinkingConfig,
  CanonicalThinkingEffort,
} from './types.js'

type Obj = Record<string, unknown>

function toDataUri(mediaType: string, data: string): string {
  return `data:${mediaType};base64,${data}`
}

function guessMimeTypeFromUrl(url: string): string {
  const lower = url.toLowerCase().split(/[?#]/, 1)[0] ?? ''
  if (lower.endsWith('.jpg') || lower.endsWith('.jpeg')) return 'image/jpeg'
  if (lower.endsWith('.webp')) return 'image/webp'
  if (lower.endsWith('.gif')) return 'image/gif'
  if (lower.endsWith('.pdf')) return 'application/pdf'
  return 'image/png'
}

function mapOpenAiEffort(thinking: CanonicalThinkingConfig | undefined): string | undefined {
  if (!thinking?.enabled) return undefined
  if (thinking.effort) {
    return thinking.effort === 'max' ? 'high' : thinking.effort
  }
  if (thinking.budgetTokens !== undefined) {
    if (thinking.budgetTokens <= 2048) return 'low'
    if (thinking.budgetTokens <= 8192) return 'medium'
    return 'high'
  }
  return 'medium'
}

function mapGeminiThinkingLevel(effort: CanonicalThinkingEffort): 'LOW' | 'MEDIUM' | 'HIGH' {
  if (effort === 'low') return 'LOW'
  if (effort === 'medium') return 'MEDIUM'
  return 'HIGH'
}

function extractToolResultContent(
  content: string | CanonicalContentPart[],
  isError?: boolean,
): { text: string; images: Array<{ url: string; mediaType?: string; data?: string }> } {
  const images: Array<{ url: string; mediaType?: string; data?: string }> = []
  let text = ''
  if (typeof content === 'string') {
    text = content
  } else {
    const texts: string[] = []
    for (const part of content) {
      if (part.type === 'text') {
        texts.push(part.text)
      } else if (part.type === 'image') {
        images.push({
          url: toDataUri(part.mediaType, part.data),
          mediaType: part.mediaType,
          data: part.data,
        })
      } else if (part.type === 'image_url') {
        images.push({ url: part.url })
      }
    }
    text = texts.join('\n')
  }
  if (isError) {
    text = text ? (text.startsWith('Error:') ? text : `Error: ${text}`) : 'Error'
  }
  return { text, images }
}

export function encodeToOpenAiChatRequest(
  req: CanonicalRequest,
  upstreamModel: string,
  opts?: { stream?: boolean; maxTokensCap?: number },
): Record<string, unknown> {
  const stream = opts?.stream ?? req.stream
  const messages: Obj[] = []

  if (req.system.length > 0) {
    messages.push({ role: 'system', content: req.system.join('\n\n') })
  }

  for (const msg of req.messages) {
    if (msg.role === 'user') {
      const regularParts: Obj[] = []
      const toolImageUrls: string[] = []

      for (const part of msg.content) {
        if (part.type === 'tool_result') {
          const { text, images } = extractToolResultContent(part.content, part.isError)
          messages.push({
            role: 'tool',
            tool_call_id: part.toolUseId,
            content: text || (images.length > 0 ? 'Tool returned an image.' : ''),
          })
          for (const img of images) toolImageUrls.push(img.url)
        } else if (part.type === 'text') {
          regularParts.push({ type: 'text', text: part.text })
        } else if (part.type === 'image') {
          regularParts.push({
            type: 'image_url',
            image_url: { url: toDataUri(part.mediaType, part.data) },
          })
        } else if (part.type === 'image_url') {
          regularParts.push({
            type: 'image_url',
            image_url: { url: part.url },
          })
        }
      }

      if (regularParts.length > 0) {
        const isSingleText = regularParts.length === 1 && regularParts[0].type === 'text'
        messages.push({
          role: 'user',
          content: isSingleText ? regularParts[0].text : regularParts,
        })
      }

      if (toolImageUrls.length > 0) {
        messages.push({
          role: 'user',
          content: toolImageUrls.map((url) => ({
            type: 'image_url',
            image_url: { url },
          })),
        })
      }
      continue
    }

    // assistant
    const texts: string[] = []
    const toolCalls: Obj[] = []
    for (const part of msg.content) {
      if (part.type === 'text') {
        if (part.text) texts.push(part.text)
      } else if (part.type === 'tool_use') {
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
    if (texts.length > 0 || toolCalls.length > 0) {
      messages.push({
        role: 'assistant',
        content: texts.length > 0 ? texts.join('\n\n') : null,
        ...(toolCalls.length > 0 ? { tool_calls: toolCalls } : {}),
      })
    }
  }

  const out: Obj = {
    model: upstreamModel,
    messages,
    stream,
  }

  if (stream) {
    out.stream_options = { include_usage: true }
  }

  if (req.maxTokens !== undefined) {
    out.max_tokens =
      opts?.maxTokensCap !== undefined ? Math.min(req.maxTokens, opts.maxTokensCap) : req.maxTokens
  } else if (opts?.maxTokensCap !== undefined) {
    out.max_tokens = opts.maxTokensCap
  }

  if (req.temperature !== undefined) out.temperature = req.temperature
  if (req.topP !== undefined) out.top_p = req.topP
  if (req.stopSequences && req.stopSequences.length > 0) out.stop = req.stopSequences

  const effort = mapOpenAiEffort(req.thinking)
  if (effort) out.reasoning_effort = effort

  if (req.tools.length > 0) {
    out.tools = req.tools.map((t) => ({
      type: 'function',
      function: {
        name: t.name,
        ...(t.description ? { description: t.description } : {}),
        parameters: t.inputSchema,
      },
    }))
    if (req.toolChoice) {
      if (req.toolChoice.type === 'auto') out.tool_choice = 'auto'
      else if (req.toolChoice.type === 'none') out.tool_choice = 'none'
      else if (req.toolChoice.type === 'any') out.tool_choice = 'required'
      else if (req.toolChoice.type === 'tool') {
        out.tool_choice = { type: 'function', function: { name: req.toolChoice.name } }
      }
    }
  }

  if (req.responseFormat) {
    if (req.responseFormat.type === 'text') {
      out.response_format = { type: 'text' }
    } else if (req.responseFormat.type === 'json_object') {
      out.response_format = { type: 'json_object' }
    } else if (req.responseFormat.type === 'json_schema') {
      out.response_format = {
        type: 'json_schema',
        json_schema: {
          name: req.responseFormat.name ?? 'response',
          schema: req.responseFormat.schema ?? {},
        },
      }
    }
  }

  return out
}

export function encodeToOpenAiResponsesRequest(
  req: CanonicalRequest,
  upstreamModel: string,
  opts?: { codexBackend?: boolean; stream?: boolean; instructionsFallback?: string },
): Record<string, unknown> {
  const codexBackend = opts?.codexBackend === true
  const stream = codexBackend ? true : (opts?.stream ?? req.stream)
  const input: Obj[] = []

  for (const msg of req.messages) {
    if (msg.role === 'user') {
      const userParts: Obj[] = []
      for (const part of msg.content) {
        if (part.type === 'tool_result') {
          const { text, images } = extractToolResultContent(part.content, part.isError)
          if (images.length > 0) {
            const outputParts: Obj[] = []
            if (text) outputParts.push({ type: 'input_text', text })
            for (const img of images) {
              outputParts.push({ type: 'input_image', image_url: img.url })
            }
            input.push({
              type: 'function_call_output',
              call_id: part.toolUseId,
              output: outputParts,
            })
          } else {
            input.push({
              type: 'function_call_output',
              call_id: part.toolUseId,
              output: text,
            })
          }
        } else if (part.type === 'text') {
          userParts.push({ type: 'input_text', text: part.text })
        } else if (part.type === 'image') {
          userParts.push({
            type: 'input_image',
            image_url: toDataUri(part.mediaType, part.data),
          })
        } else if (part.type === 'image_url') {
          userParts.push({
            type: 'input_image',
            image_url: part.url,
          })
        } else if (part.type === 'media' && part.mediaType.startsWith('audio/')) {
          userParts.push({
            type: 'input_audio',
            audio_url: toDataUri(part.mediaType, part.data),
          })
        }
      }
      if (userParts.length > 0) {
        input.push({
          type: 'message',
          role: 'user',
          content: userParts,
        })
      }
      continue
    }

    // assistant
    const textParts: Obj[] = []
    const calls: Obj[] = []
    for (const part of msg.content) {
      if (part.type === 'text') {
        if (part.text) textParts.push({ type: 'output_text', text: part.text })
      } else if (part.type === 'tool_use') {
        calls.push({
          type: 'function_call',
          call_id: part.id,
          name: part.name,
          arguments: JSON.stringify(part.input ?? {}),
        })
      }
    }
    if (textParts.length > 0) {
      input.push({
        type: 'message',
        role: 'assistant',
        content: textParts,
      })
    }
    input.push(...calls)
  }

  const out: Obj = {
    model: upstreamModel,
    input,
    stream,
    store: false,
  }

  const systemText = req.system.join('\n\n').trim()
  if (systemText) {
    out.instructions = systemText
  } else if (codexBackend) {
    out.instructions = opts?.instructionsFallback?.trim() || 'You are a helpful assistant.'
  }

  const effort = mapOpenAiEffort(req.thinking)
  if (effort) {
    out.reasoning = { effort }
  }

  if (req.tools.length > 0) {
    out.tools = req.tools.map((t) => ({
      type: 'function',
      name: t.name,
      ...(t.description ? { description: t.description } : {}),
      parameters: t.inputSchema,
    }))
    if (req.toolChoice) {
      if (req.toolChoice.type === 'auto') out.tool_choice = 'auto'
      else if (req.toolChoice.type === 'none') out.tool_choice = 'none'
      else if (req.toolChoice.type === 'any') out.tool_choice = 'required'
      else if (req.toolChoice.type === 'tool') {
        out.tool_choice = { type: 'function', name: req.toolChoice.name }
      }
    }
  }

  // ChatGPT Codex backend rejects max_output_tokens, temperature, top_p, and text.format.
  if (!codexBackend) {
    if (req.maxTokens !== undefined) out.max_output_tokens = req.maxTokens
    if (req.temperature !== undefined) out.temperature = req.temperature
    if (req.topP !== undefined) out.top_p = req.topP
    if (req.responseFormat) {
      if (req.responseFormat.type === 'text') {
        out.text = { format: { type: 'text' } }
      } else if (req.responseFormat.type === 'json_object') {
        out.text = { format: { type: 'json_object' } }
      } else if (req.responseFormat.type === 'json_schema') {
        out.text = {
          format: {
            type: 'json_schema',
            name: req.responseFormat.name ?? 'response',
            schema: req.responseFormat.schema ?? {},
          },
        }
      }
    }
  }

  return out
}

function encodeAnthropicContentParts(parts: CanonicalContentPart[]): Obj[] {
  const blocks: Obj[] = []
  for (const part of parts) {
    switch (part.type) {
      case 'text':
        if (part.text.length > 0) blocks.push({ type: 'text', text: part.text })
        break
      case 'thinking':
        // Anthropic requires a valid signature to replay thinking blocks.
        if (part.signature) {
          blocks.push({ type: 'thinking', thinking: part.text, signature: part.signature })
        }
        break
      case 'image':
        blocks.push({
          type: 'image',
          source: { type: 'base64', media_type: part.mediaType, data: part.data },
        })
        break
      case 'image_url':
        blocks.push({
          type: 'image',
          source: { type: 'url', url: part.url },
        })
        break
      case 'tool_use':
        blocks.push({
          type: 'tool_use',
          id: part.id,
          name: part.name,
          input: part.input ?? {},
        })
        break
      case 'tool_result': {
        const encodedContent =
          typeof part.content === 'string'
            ? part.content
            : encodeAnthropicContentParts(part.content)
        blocks.push({
          type: 'tool_result',
          tool_use_id: part.toolUseId,
          content: encodedContent,
          ...(part.isError ? { is_error: true } : {}),
        })
        break
      }
    }
  }
  return blocks
}

export function encodeToAnthropicRequest(
  req: CanonicalRequest,
  upstreamModel: string,
  opts?: { stream?: boolean; defaultMaxTokens?: number; allowXhighEffort?: boolean },
): Record<string, unknown> {
  const defaultMaxTokens = opts?.defaultMaxTokens ?? 8192
  const messages: Array<{ role: 'user' | 'assistant'; content: Obj[] }> = []

  for (const msg of req.messages) {
    const blocks = encodeAnthropicContentParts(msg.content)
    if (!blocks.length) continue
    const prev = messages.at(-1)
    if (prev && prev.role === msg.role) {
      prev.content.push(...blocks)
    } else {
      messages.push({ role: msg.role, content: blocks })
    }
  }

  let maxTokens = req.maxTokens ?? defaultMaxTokens
  if (
    req.thinking?.enabled &&
    req.thinking.budgetTokens &&
    maxTokens <= req.thinking.budgetTokens
  ) {
    maxTokens = req.thinking.budgetTokens + 1024
  }

  const out: Obj = {
    model: upstreamModel,
    max_tokens: maxTokens,
    stream: opts?.stream ?? req.stream,
    messages,
  }

  if (req.system.length > 0) {
    out.system = req.system.join('\n\n')
  }

  if (req.temperature !== undefined) out.temperature = req.temperature
  if (req.topP !== undefined) out.top_p = req.topP
  if (req.stopSequences && req.stopSequences.length > 0) {
    out.stop_sequences = req.stopSequences
  }

  if (req.tools.length > 0) {
    out.tools = req.tools.map((t) => ({
      name: t.name,
      ...(t.description ? { description: t.description } : {}),
      input_schema: t.inputSchema,
    }))
    if (req.toolChoice) {
      if (req.toolChoice.type === 'tool') {
        out.tool_choice = { type: 'tool', name: req.toolChoice.name }
      } else {
        out.tool_choice = { type: req.toolChoice.type }
      }
    }
  }

  if (req.thinking) {
    if (!req.thinking.enabled) {
      out.thinking = { type: 'disabled' }
    } else {
      if (req.thinking.budgetTokens && req.thinking.budgetTokens > 0) {
        out.thinking = { type: 'enabled', budget_tokens: req.thinking.budgetTokens }
      }
      if (req.thinking.effort) {
        const effort =
          req.thinking.effort === 'xhigh' && opts?.allowXhighEffort !== true
            ? 'high'
            : req.thinking.effort
        out.output_config = { effort }
      }
    }
  }

  return out
}

export function encodeToGeminiRequest(
  req: CanonicalRequest,
  opts?: { includeThinkingConfig?: boolean },
): Record<string, unknown> {
  const contents: Array<{ role: 'user' | 'model'; parts: Obj[] }> = []
  const toolIdToName = new Map<string, string>()

  for (const msg of req.messages) {
    const role: 'user' | 'model' = msg.role === 'assistant' ? 'model' : 'user'
    const parts: Obj[] = []

    for (const part of msg.content) {
      switch (part.type) {
        case 'text':
          if (part.text.length > 0) parts.push({ text: part.text })
          break
        case 'thinking':
          // Foreign thought text is omitted from Gemini replay history.
          break
        case 'image':
        case 'media':
          parts.push({
            inlineData: {
              mimeType: part.mediaType,
              data: part.data,
            },
          })
          break
        case 'image_url':
          parts.push({
            fileData: {
              fileUri: part.url,
              mimeType: guessMimeTypeFromUrl(part.url),
            },
          })
          break
        case 'tool_use':
          toolIdToName.set(part.id, part.name)
          parts.push({
            functionCall: {
              name: part.name,
              args: part.input ?? {},
              ...(part.id ? { id: part.id } : {}),
            },
            ...(part.thoughtSignature ? { thoughtSignature: part.thoughtSignature } : {}),
          })
          break
        case 'tool_result': {
          const { text, images } = extractToolResultContent(part.content, false)
          const fnName = part.name ?? toolIdToName.get(part.toolUseId) ?? 'tool'
          parts.push({
            functionResponse: {
              name: fnName,
              ...(part.toolUseId ? { id: part.toolUseId } : {}),
              response: part.isError ? { error: text || 'Error' } : { output: text },
            },
          })
          for (const img of images) {
            if (img.mediaType && img.data) {
              parts.push({
                inlineData: { mimeType: img.mediaType, data: img.data },
              })
            } else {
              parts.push({
                fileData: { fileUri: img.url, mimeType: guessMimeTypeFromUrl(img.url) },
              })
            }
          }
          break
        }
      }
    }

    if (!parts.length) continue
    const prev = contents.at(-1)
    if (prev && prev.role === role) {
      prev.parts.push(...parts)
    } else {
      contents.push({ role, parts })
    }
  }

  const out: Obj = { contents }

  if (req.system.length > 0) {
    out.systemInstruction = {
      parts: req.system.map((text) => ({ text })),
    }
  }

  const generationConfig: Obj = {}
  if (req.maxTokens !== undefined) generationConfig.maxOutputTokens = req.maxTokens
  if (req.temperature !== undefined) generationConfig.temperature = req.temperature
  if (req.topP !== undefined) generationConfig.topP = req.topP
  if (req.stopSequences && req.stopSequences.length > 0) {
    generationConfig.stopSequences = req.stopSequences
  }

  if (opts?.includeThinkingConfig !== false && req.thinking) {
    if (!req.thinking.enabled) {
      generationConfig.thinkingConfig = { thinkingBudget: 0 }
    } else {
      const tc: Obj = { includeThoughts: true }
      if (req.thinking.budgetTokens !== undefined) {
        tc.thinkingBudget = req.thinking.budgetTokens
      } else if (req.thinking.effort) {
        tc.thinkingLevel = mapGeminiThinkingLevel(req.thinking.effort)
      }
      generationConfig.thinkingConfig = tc
    }
  }

  if (req.responseFormat) {
    if (req.responseFormat.type === 'json_object') {
      generationConfig.responseMimeType = 'application/json'
    } else if (req.responseFormat.type === 'json_schema') {
      generationConfig.responseMimeType = 'application/json'
      if (req.responseFormat.schema) {
        generationConfig.responseSchema = req.responseFormat.schema
      }
    }
  }

  if (Object.keys(generationConfig).length > 0) {
    out.generationConfig = generationConfig
  }

  if (req.tools.length > 0) {
    out.tools = [
      {
        functionDeclarations: req.tools.map((t) => ({
          name: t.name,
          ...(t.description ? { description: t.description } : {}),
          parameters: t.inputSchema,
        })),
      },
    ]
    if (req.toolChoice) {
      if (req.toolChoice.type === 'auto') {
        out.toolConfig = { functionCallingConfig: { mode: 'AUTO' } }
      } else if (req.toolChoice.type === 'none') {
        out.toolConfig = { functionCallingConfig: { mode: 'NONE' } }
      } else if (req.toolChoice.type === 'any') {
        out.toolConfig = { functionCallingConfig: { mode: 'ANY' } }
      } else if (req.toolChoice.type === 'tool') {
        out.toolConfig = {
          functionCallingConfig: {
            mode: 'ANY',
            allowedFunctionNames: [req.toolChoice.name],
          },
        }
      }
    }
  }

  return out
}

export function wrapGeminiV1InternalEnvelope(
  geminiBody: Record<string, unknown>,
  opts: {
    upstreamModel: string
    project?: string
    requestId?: string
    sessionId?: string
    requestType?: string
  },
): Record<string, unknown> {
  const sessionId = opts.sessionId ?? randomUUID()
  return {
    project: opts.project ?? '',
    requestId: opts.requestId ?? `req_${randomUUID()}`,
    model: opts.upstreamModel,
    userAgent: 'antigravity',
    requestType: opts.requestType ?? 'agent',
    request: {
      ...geminiBody,
      sessionId,
    },
  }
}
