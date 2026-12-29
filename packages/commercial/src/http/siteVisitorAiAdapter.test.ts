import assert from 'node:assert/strict'
import { test } from 'node:test'
import {
  BOX_API_MODELS,
  BOX_GPT_WEB_MODELS,
  OPENCODE_GO_CHAT_MODELS,
  OPENCODE_GO_RESPONSES_MODELS,
} from '@openclaude/protocol'
import { SITE_VISITOR_MAX_TOKENS_CEILING, type SiteVisitorAiRequest } from '../sites/siteOverhaulTypes.js'
import { OPENAI_CHAT_GO_MAX_TOKENS } from './proxy/openAiChatGoBridge.js'
import { OPENAI_RESPONSES_GO_MAX_TOKENS } from './proxy/openAiResponsesGoBridge.js'
import { estimateInputTokens, PROXY_MAX_OUTPUT_TOKENS } from './proxy/shared.js'
import {
  DEFAULT_VISITOR_AI_MODEL,
  resolveNativeMaxOutputTokens,
  resolveVisitorMaxTokens,
} from './siteVisitorAiAdapter.js'
import { buildAnthropicMessagesBody } from './siteVisitorAiRequest.js'

test('visitor output: the actual bridge caps precede family defaults', () => {
  for (const [models, limit] of [
    [OPENCODE_GO_CHAT_MODELS, OPENAI_CHAT_GO_MAX_TOKENS],
    [OPENCODE_GO_RESPONSES_MODELS, OPENAI_RESPONSES_GO_MAX_TOKENS],
  ] as const) {
    for (const model of Object.keys(models)) {
      assert.deepEqual(resolveNativeMaxOutputTokens(model), { maxOutput: limit }, model)
      assert.equal(resolveVisitorMaxTokens(model, limit + 1), limit, model)
    }
  }
  for (const { id, maxOutputTokens } of [...BOX_API_MODELS, ...BOX_GPT_WEB_MODELS]) {
    assert.deepEqual(resolveNativeMaxOutputTokens(id), { maxOutput: maxOutputTokens }, id)
    assert.equal(resolveVisitorMaxTokens(id, maxOutputTokens + 1), maxOutputTokens, id)
  }
  assert.equal(resolveVisitorMaxTokens('kimi-k2.7-code-go'), 32_000)
  assert.equal(resolveVisitorMaxTokens('kimi-k2.7-code'), 32_768)
})

test('visitor output: exact, ordered prefix and substring precedence remain distinct', () => {
  assert.equal(DEFAULT_VISITOR_AI_MODEL, 'deepseek-v4-flash')
  const cases = [
    ['  DEEPSEEK-V4-FLASH  ', 384_000],
    ['deepseek-chat', 8_192],
    ['deepseek-chat-next', null],
    ['MiniMax-M3.1-Flash-test', 524_288],
    ['MiniMax-M3.1', 131_072],
    ['box-api-claude-haiku-4-5', 64_000],
    ['box-api-claude-haiku-4-5-suffix', 128_000],
    ['provider/claude-haiku-4-5-20251001', 64_000],
    ['provider/claude-opus-4-8', 128_000],
    ['provider/claude-opus-4-5', 64_000],
    ['provider/claude-opus-4-1', 32_000],
    ['claude-3-haiku-and-claude-3-5-sonnet', 8_192],
    ['glm-5-claude-sonnet-4', 131_072],
    ['constructor', null],
    ['  ', null],
  ] as const
  for (const [model, cap] of cases) {
    assert.deepEqual(resolveNativeMaxOutputTokens(model), cap === null ? null : { maxOutput: cap }, model)
  }
})

test('visitor output: only shared-window families deduct input, never below one', () => {
  for (const [model, cap] of [
    ['k3-256k', 262_144],
    ['kimi-k3-beta', 1_048_576],
    ['K3.1-Pro', 1_048_576],
  ] as const) {
    assert.deepEqual(resolveNativeMaxOutputTokens(model), { maxOutput: cap, contextBound: true })
    assert.equal(resolveVisitorMaxTokens(model, undefined, -1), cap)
    assert.equal(resolveVisitorMaxTokens(model, undefined, 1.8), cap - 1)
    for (const requested of [cap - 11, cap - 10, cap - 9]) {
      assert.equal(resolveVisitorMaxTokens(model, requested, 10), Math.min(requested, cap - 10))
    }
    for (const input of [cap - 1, cap, cap + 1]) {
      assert.equal(resolveVisitorMaxTokens(model, undefined, input), 1)
    }
  }
  assert.equal(resolveVisitorMaxTokens('MiniMax-M4', undefined, 100), 262_144)
  assert.equal(resolveVisitorMaxTokens('future-model', undefined, 100), 65_536)
  assert.equal(resolveVisitorMaxTokens('future-model', 200_000.8), 200_000)
  assert.equal(resolveVisitorMaxTokens('future-model', 0), 1)
  assert.equal(resolveVisitorMaxTokens('future-model', PROXY_MAX_OUTPUT_TOKENS + 1), PROXY_MAX_OUTPUT_TOKENS)
})

test('visitor body: system text and the transcript share the same budget only on context-bound routes', () => {
  assert.equal(SITE_VISITOR_MAX_TOKENS_CEILING, PROXY_MAX_OUTPUT_TOKENS)
  const request: SiteVisitorAiRequest = {
    slug: 'demo', siteId: 'site', visitorUserId: 1, visitorSub: 'visitor',
    messages: [
      { role: 'system', content: '约束一' },
      { role: 'user', content: 'Hello!' },
      { role: 'system', content: '约束二' },
      { role: 'assistant', content: '你好' },
    ],
  }
  const system = '约束一\n\n约束二'
  const messages = request.messages.filter((m) => m.role !== 'system')
  const body = { messages, system, metadata: { session_id: 'site:demo' }, stream: true }
  assert.deepEqual(buildAnthropicMessagesBody(request, DEFAULT_VISITOR_AI_MODEL), {
    ...body, model: DEFAULT_VISITOR_AI_MODEL, max_tokens: 384_000, thinking: { type: 'disabled' },
  })
  const model = 'k3-256k'
  const input = estimateInputTokens({ model, messages, system, max_tokens: 1 })
  assert.deepEqual(buildAnthropicMessagesBody({
    ...request, model, maxTokens: 262_144, reasoningEffort: 'high', temperature: 0,
  }, DEFAULT_VISITOR_AI_MODEL), {
    ...body, model, max_tokens: 262_144 - input, output_config: { effort: 'high' }, temperature: 0,
  })
})
