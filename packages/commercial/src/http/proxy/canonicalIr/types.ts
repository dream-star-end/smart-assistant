/**
 * Canonical Intermediate Representation (IR) for bidirectional protocol conversion
 * across OpenAI Chat Completions, OpenAI Responses, Anthropic Messages, and Google Gemini.
 *
 * Usage accounting invariant (shared with `billing/calculator.ts` and Go bridges):
 * - `inputTokens`: non-cached input tokens (disjoint from `cacheReadTokens` and `cacheWriteTokens`)
 * - `cacheReadTokens`: prompt tokens served from cache
 * - `cacheWriteTokens`: prompt tokens written to cache
 * - `outputTokens`: total billable output tokens (includes `thoughtsTokens`)
 * - `thoughtsTokens`: reasoning/thinking subset of `outputTokens`
 */

export type ExternalProtocol = 'openai_chat' | 'openai_responses' | 'anthropic' | 'gemini'

export type CanonicalStopReason = 'stop' | 'length' | 'tool_use' | 'content_filter' | 'error'

export type CanonicalThinkingEffort = 'low' | 'medium' | 'high' | 'xhigh' | 'max'

export type CanonicalContentPart =
  | { type: 'text'; text: string }
  | { type: 'thinking'; text: string; signature?: string }
  | { type: 'image'; mediaType: string; data: string }
  | { type: 'image_url'; url: string }
  | { type: 'media'; mediaType: string; data: string }
  | {
      type: 'tool_use'
      id: string
      name: string
      input: Record<string, unknown>
      thoughtSignature?: string
    }
  | {
      type: 'tool_result'
      toolUseId: string
      name?: string
      content: string | CanonicalContentPart[]
      isError?: boolean
    }

export interface CanonicalMessage {
  role: 'user' | 'assistant'
  content: CanonicalContentPart[]
}

export interface CanonicalTool {
  name: string
  description?: string
  inputSchema: Record<string, unknown>
}

export type CanonicalToolChoice =
  | { type: 'auto' }
  | { type: 'none' }
  | { type: 'any' }
  | { type: 'tool'; name: string }

export interface CanonicalThinkingConfig {
  enabled: boolean
  effort?: CanonicalThinkingEffort
  budgetTokens?: number
}

export interface CanonicalRequest {
  model: string
  system: string[]
  messages: CanonicalMessage[]
  tools: CanonicalTool[]
  toolChoice?: CanonicalToolChoice
  stream: boolean
  maxTokens?: number
  temperature?: number
  topP?: number
  stopSequences?: string[]
  thinking?: CanonicalThinkingConfig
  responseFormat?: {
    type: 'text' | 'json_object' | 'json_schema'
    schema?: Record<string, unknown>
    name?: string
  }
  streamIncludeUsage?: boolean
}

export interface CanonicalUsage {
  inputTokens: number
  outputTokens: number
  cacheReadTokens: number
  cacheWriteTokens: number
  thoughtsTokens: number
}

export type CanonicalStreamEvent =
  | { type: 'message_start'; id: string; model: string }
  | { type: 'thinking_delta'; text: string }
  | { type: 'thinking_signature'; signature: string }
  | { type: 'text_delta'; text: string }
  | { type: 'tool_call_start'; index: number; id: string; name: string; thoughtSignature?: string }
  | { type: 'tool_call_delta'; index: number; argumentsDelta: string }
  | { type: 'tool_call_end'; index: number }
  | { type: 'usage'; usage: Partial<CanonicalUsage> }
  | { type: 'message_end'; stopReason: CanonicalStopReason; usage?: Partial<CanonicalUsage> }
  | { type: 'error'; code: string; message: string; status?: number }

export interface CanonicalResponse {
  id: string
  model: string
  content: CanonicalContentPart[]
  stopReason: CanonicalStopReason
  usage: CanonicalUsage
}
