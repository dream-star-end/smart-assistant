import {
  boxApiModelById,
  boxGptWebModelById,
  OPENCODE_GO_CHAT_MODELS,
  OPENCODE_GO_RESPONSES_MODELS,
} from '@openclaude/protocol'
import {
  VISITOR_AI_EXACT_OUTPUT,
  VISITOR_AI_PREFIX_OUTPUT,
  VISITOR_AI_SUBSTRING_OUTPUT,
  type VisitorAiOutputLimit,
} from '../platformDefaults.js'
import type { SiteVisitorAiRequest } from '../sites/siteOverhaulTypes.js'
import { SitesError } from '../sites/types.js'
import { OPENAI_CHAT_GO_MAX_TOKENS } from './proxy/openAiChatGoBridge.js'
import { OPENAI_RESPONSES_GO_MAX_TOKENS } from './proxy/openAiResponsesGoBridge.js'
import { estimateInputTokens, PROXY_MAX_OUTPUT_TOKENS } from './proxy/shared.js'

const DEFAULT_UNKNOWN_MODEL_MAX_TOKENS = 65_536

export function resolveNativeMaxOutputTokens(model: string): VisitorAiOutputLimit | null {
  const m = model.trim().toLowerCase()
  if (!m) return null
  // Match the actual bridge caps before applying compatibility aliases and family defaults.
  if (Object.hasOwn(OPENCODE_GO_CHAT_MODELS, m)) return { maxOutput: OPENAI_CHAT_GO_MAX_TOKENS }
  if (Object.hasOwn(OPENCODE_GO_RESPONSES_MODELS, m)) return { maxOutput: OPENAI_RESPONSES_GO_MAX_TOKENS }
  const box = boxApiModelById(m) ?? boxGptWebModelById(m)
  if (box) return { maxOutput: box.maxOutputTokens }
  if (Object.hasOwn(VISITOR_AI_EXACT_OUTPUT, m)) return VISITOR_AI_EXACT_OUTPUT[m]!
  for (const [prefixes, spec] of VISITOR_AI_PREFIX_OUTPUT) {
    for (const prefix of prefixes) if (m.startsWith(prefix)) return spec
  }
  for (const [substrings, spec] of VISITOR_AI_SUBSTRING_OUTPUT) {
    for (const part of substrings) if (m.includes(part)) return spec
  }
  return null
}

export function resolveVisitorMaxTokens(
  model: string,
  requestedMaxTokens?: number,
  estimatedInputTokens = 0,
): number {
  return clampVisitorOutput(resolveNativeMaxOutputTokens(model), requestedMaxTokens, estimatedInputTokens)
}

function clampVisitorOutput(
  spec: VisitorAiOutputLimit | null,
  requestedMaxTokens: number | undefined,
  estimatedInputTokens: number,
): number {
  // Unknown models only default to 64 Ki tokens when the caller omitted a budget.
  if (!spec && requestedMaxTokens === undefined) return DEFAULT_UNKNOWN_MODEL_MAX_TOKENS
  const available = spec?.contextBound
    ? Math.max(1, spec.maxOutput - Math.max(0, Math.trunc(estimatedInputTokens)))
    : spec?.maxOutput ?? PROXY_MAX_OUTPUT_TOKENS
  const cap = Math.min(available, PROXY_MAX_OUTPUT_TOKENS)
  return requestedMaxTokens === undefined ? cap : Math.max(1, Math.min(Math.trunc(requestedMaxTokens), cap))
}

export function buildAnthropicMessagesBody(req: SiteVisitorAiRequest, defaultModel: string): Record<string, unknown> {
  const systemParts: string[] = []
  const chatMessages: Array<{ role: 'user' | 'assistant'; content: string }> = []
  for (const msg of req.messages) {
    if (msg.role === 'system') systemParts.push(msg.content)
    else chatMessages.push({ role: msg.role, content: msg.content })
  }
  if (chatMessages.length === 0) {
    throw new SitesError('INVALID_INPUT', 'messages 至少需要包含一条 user 对话消息', 400)
  }
  const model = req.model || defaultModel
  const system = systemParts.length > 0 ? systemParts.join('\n\n') : undefined
  // Only shared-window models deduct input from output. Don't stringify and count
  // the entire transcript here for other routes; the proxy still meters it independently.
  const spec = resolveNativeMaxOutputTokens(model)
  const estimatedInputTokens = spec?.contextBound
    ? estimateInputTokens({
        model,
        max_tokens: 1,
        messages: chatMessages,
        ...(system !== undefined ? { system } : {}),
      })
    : 0
  const body: Record<string, unknown> = {
    model,
    max_tokens: clampVisitorOutput(spec, req.maxTokens, estimatedInputTokens),
    messages: chatMessages,
    stream: true,
    metadata: { session_id: `site:${req.slug}` },
  }
  if (system !== undefined) body.system = system
  if (req.temperature !== undefined) body.temperature = req.temperature
  if (req.thinking !== undefined) {
    body.thinking = req.thinking
  } else if (!req.model && !req.reasoningEffort) {
    // Visitor AI default route (deepseek-v4-flash) disables hidden deep thinking by default
    // so ordinary site chat returns low-latency direct answers instead of burning tokens on CoT.
    body.thinking = { type: 'disabled' }
  }
  if (req.reasoningEffort !== undefined) {
    body.output_config = { effort: req.reasoningEffort }
  }
  return body
}
