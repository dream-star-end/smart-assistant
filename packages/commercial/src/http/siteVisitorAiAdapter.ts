import { AsyncLocalStorage } from 'node:async_hooks'
import { randomUUID } from 'node:crypto'
import { EventEmitter } from 'node:events'
import type { IncomingMessage, ServerResponse } from 'node:http'
import { PassThrough, Readable } from 'node:stream'
import {
  OPENCODE_GO_CHAT_MODELS,
  OPENCODE_GO_RESPONSES_MODELS,
  type StaticProviderKeys,
} from '@openclaude/protocol'
import type { Pool } from 'pg'
import { listEnabledGroupsForModel } from '../account-pool/groups.js'
import type { AccountHealthTracker } from '../account-pool/health.js'
import type { AccountScheduler } from '../account-pool/scheduler.js'
import { getPhase6AccountUuidEnforce, getSessionPinMode } from '../admin/runtimeFlags.js'
import { IdentityError, type IdentityStrategy, type ProxyIdentity, authorizeProxyIdentity } from '../auth/proxyIdentity.js'
import type { UserModelAuthzLoader } from '../auth/userModelAuthz.js'
import type { PreCheckRedis } from '../billing/preCheck.js'
import type { PricingCache } from '../billing/pricing.js'
import type { CommercialConfig } from '../config.js'
import { type Logger, rootLogger } from '../logging/logger.js'
import type { RateLimitRedis } from '../middleware/rateLimit.js'
import type { PlatformContextLoader } from '../platform/platformContextLoader.js'
import type { SiteVisitorAiPort, SiteVisitorAiRequest, SiteVisitorAiResult } from '../sites/siteOverhaulTypes.js'
import { SitesError } from '../sites/types.js'
import { makeAnthropicProxyHandler } from './proxy/index.js'
import { OPENAI_CHAT_GO_MAX_TOKENS } from './proxy/openAiChatGoBridge.js'
import { OPENAI_RESPONSES_GO_MAX_TOKENS } from './proxy/openAiResponsesGoBridge.js'
import type { AnthropicProxyDeps } from './proxy/proxyDepsTypes.js'
import {
  ANTHROPIC_VERSION,
  PROXY_MAX_OUTPUT_TOKENS,
  estimateInputTokens,
} from './proxy/shared.js'
import { staticProviderKeysFromConfig } from './proxy/staticProviderMeta.js'

export const DEFAULT_VISITOR_AI_MODEL = 'deepseek-v4-flash' // oc-model-chore: hosted-site visitor AI default when caller omits model
const DEFAULT_UNKNOWN_MODEL_MAX_TOKENS = 65_536
export const VISITOR_AI_IDLE_TIMEOUT_MS = 120_000
/** Strictly below preCheck's 300s default reservation TTL so credit holds stay valid for the full call. */
export const VISITOR_AI_MAX_WALL_MS = 270_000
export const VISITOR_AI_MAX_JSON_CONTENT_BYTES = 4 * 1024 * 1024
const MAX_SSE_EVENT_BUFFER_BYTES = 2 * 1024 * 1024
const ISOLATED_SITE_CONTEXT_LOADER: PlatformContextLoader = {
  async load() { return null },
  invalidate() {},
}

interface NativeOutputLimitSpec {
  readonly maxOutput: number
  /** Models whose upstream max_tokens shares the full context window (input + output <= maxOutput). */
  readonly contextBound?: boolean
}

const NATIVE_EXACT_OUTPUT_LIMITS: Readonly<Record<string, NativeOutputLimitSpec>> = {
  'deepseek-chat': { maxOutput: 8_192 },
  'deepseek-reasoner': { maxOutput: 65_536 },
  'deepseek-flash': { maxOutput: 384_000 },
  'kimi-k2.7-code': { maxOutput: 32_768 },
  'kimi-k2.7-code-go': { maxOutput: 32_768 },
  'kimi-k2.5': { maxOutput: 65_536 },
  'k3-256k': { maxOutput: 262_144, contextBound: true },
  'minimax-m4': { maxOutput: 262_144 },
  'oc-catalog-canary-glm52': { maxOutput: 131_072 },
  'box-api-claude-haiku-4-5': { maxOutput: 64_000 },
}

const NATIVE_PREFIX_OUTPUT_LIMITS: ReadonlyArray<readonly [string, NativeOutputLimitSpec]> = [
  ['deepseek-v4-flash', { maxOutput: 384_000 }],
  ['deepseek-v4.1-flash', { maxOutput: 384_000 }],
  ['deepseek-v4-pro', { maxOutput: 384_000 }],
  ['kimi-k2.6', { maxOutput: 65_536 }],
  ['kimi-k3', { maxOutput: 1_048_576, contextBound: true }],
  ['k3.1-pro', { maxOutput: 1_048_576, contextBound: true }],
  ['minimax-m4-', { maxOutput: 262_144 }],
  ['minimax-m3.1-flash', { maxOutput: 524_288 }],
  ['minimax-m3', { maxOutput: 131_072 }],
  ['minimax-m2', { maxOutput: 131_072 }],
  ['glm-5', { maxOutput: 131_072 }],
  ['qwen3.8-max', { maxOutput: 131_072 }],
  ['qwen3.8-flash', { maxOutput: 131_072 }],
  ['qwen3.7-plus', { maxOutput: 65_536 }],
  ['qwen3.7-max', { maxOutput: 65_536 }],
  ['gemini-4-', { maxOutput: 65_536 }],
  ['gemini-3', { maxOutput: 65_536 }],
  ['box-api-claude-', { maxOutput: 128_000 }],
  ['box-claude-', { maxOutput: 128_000 }],
  ['box-gpt-', { maxOutput: 128_000 }],
  ['gpt-6', { maxOutput: 128_000 }],
  ['gpt-5', { maxOutput: 128_000 }],
  ['opencode-grok-', { maxOutput: 128_000 }],
  ['grok-', { maxOutput: 128_000 }],
]

const NATIVE_SUBSTRING_OUTPUT_LIMITS: ReadonlyArray<readonly [string, NativeOutputLimitSpec]> = [
  ['claude-opus-4-6', { maxOutput: 128_000 }],
  ['claude-opus-4-7', { maxOutput: 128_000 }],
  ['claude-opus-4-8', { maxOutput: 128_000 }],
  ['claude-sonnet-4-6', { maxOutput: 128_000 }],
  ['claude-haiku-5-5', { maxOutput: 128_000 }],
  ['claude-opus-5', { maxOutput: 128_000 }],
  ['claude-sonnet-5', { maxOutput: 128_000 }],
  ['claude-opus-4-5', { maxOutput: 64_000 }],
  ['claude-sonnet-4-5', { maxOutput: 64_000 }],
  ['claude-haiku-4-5', { maxOutput: 64_000 }],
  ['claude-3-7-sonnet', { maxOutput: 64_000 }],
  ['claude-sonnet-4', { maxOutput: 64_000 }],
  ['claude-opus-4-1', { maxOutput: 32_000 }],
  ['claude-opus-4', { maxOutput: 32_000 }],
  ['claude-3-5-sonnet', { maxOutput: 8_192 }],
  ['claude-3-5-haiku', { maxOutput: 8_192 }],
  ['claude-3-sonnet', { maxOutput: 8_192 }],
  ['claude-3-opus', { maxOutput: 4_096 }],
  ['claude-3-haiku', { maxOutput: 4_096 }],
]

export function resolveNativeMaxOutputTokens(model: string): NativeOutputLimitSpec | null {
  const m = model.trim().toLowerCase()
  if (!m) return null
  // Align with OpenCode Go Chat/Responses bridges so preCheck reservation matches actual upstream cap.
  if (Object.hasOwn(OPENCODE_GO_CHAT_MODELS, m)) return { maxOutput: OPENAI_CHAT_GO_MAX_TOKENS }
  if (Object.hasOwn(OPENCODE_GO_RESPONSES_MODELS, m)) return { maxOutput: OPENAI_RESPONSES_GO_MAX_TOKENS }
  if (Object.hasOwn(NATIVE_EXACT_OUTPUT_LIMITS, m)) return NATIVE_EXACT_OUTPUT_LIMITS[m]!
  for (const [prefix, spec] of NATIVE_PREFIX_OUTPUT_LIMITS) {
    if (m.startsWith(prefix)) return spec
  }
  for (const [substr, spec] of NATIVE_SUBSTRING_OUTPUT_LIMITS) {
    if (m.includes(substr)) return spec
  }
  return null
}

export function resolveVisitorMaxTokens(
  model: string,
  requestedMaxTokens?: number,
  estimatedInputTokens = 0,
): number {
  const nativeSpec = resolveNativeMaxOutputTokens(model)
  if (nativeSpec) {
    const safeInput = Math.max(0, Math.trunc(estimatedInputTokens))
    const nativeCap = nativeSpec.contextBound
      ? Math.max(1, nativeSpec.maxOutput - Math.min(safeInput, nativeSpec.maxOutput - 1))
      : nativeSpec.maxOutput
    const boundedNativeCap = Math.min(nativeCap, PROXY_MAX_OUTPUT_TOKENS)
    if (requestedMaxTokens !== undefined) {
      return Math.max(1, Math.min(Math.trunc(requestedMaxTokens), boundedNativeCap))
    }
    return boundedNativeCap
  }
  if (requestedMaxTokens !== undefined) {
    return Math.max(1, Math.min(Math.trunc(requestedMaxTokens), PROXY_MAX_OUTPUT_TOKENS))
  }
  return DEFAULT_UNKNOWN_MODEL_MAX_TOKENS
}

export interface SiteVisitorAiAdapterDeps {
  pgPool: Pool
  cfg?: Partial<CommercialConfig>
  staticProviderKeys?: StaticProviderKeys
  apiKeyPoolEnabled?: boolean | readonly string[]
  pricing: PricingCache
  preCheckRedis: PreCheckRedis
  scheduler: AccountScheduler
  loadUserModelAuthz: UserModelAuthzLoader
  rateLimitRedis: RateLimitRedis
  healthTracker?: AccountHealthTracker
  triggerCodexDisableFanout?: (accountId: bigint) => void
  broadcastToUser?: (uid: bigint, payload: unknown) => void
  appendCostCredits?: AnthropicProxyDeps['appendCostCredits']
  fetchImpl?: typeof fetch
  upstreamEndpoint?: string
  defaultModel?: string
  maxConcurrentPerUid?: number
  responseHighWaterMarkBytes?: number
  idleTimeoutMs?: number
  maxWallMs?: number
  maxJsonContentBytes?: number
  logger?: Logger
}

const DEFAULT_PROXY_RESPONSE_HWM_BYTES = 32 * 1024

class MemoryProxyResponse extends EventEmitter {
  statusCode = 200
  headersSent = false
  writableEnded = false
  destroyed = false
  private readonly headers = new Map<string, string | number | readonly string[]>()
  private readonly bodyStream: PassThrough
  private readonly onActivity?: () => void
  private closed = false
  private resolveHeadersReady!: () => void
  readonly headersReady: Promise<void>

  constructor(highWaterMark = DEFAULT_PROXY_RESPONSE_HWM_BYTES, onActivity?: () => void) {
    super()
    this.onActivity = onActivity
    this.bodyStream = new PassThrough({ highWaterMark })
    this.bodyStream.on('drain', () => this.emit('drain'))
    this.bodyStream.on('error', (err) => {
      if (this.listenerCount('error') > 0) this.emit('error', err)
    })
    this.headersReady = new Promise<void>((r) => { this.resolveHeadersReady = r })
  }
  setHeader(name: string, value: string | number | readonly string[]): this {
    this.headers.set(name.toLowerCase(), value)
    return this
  }
  getHeader(name: string) { return this.headers.get(name.toLowerCase()) }
  removeHeader(name: string): void { this.headers.delete(name.toLowerCase()) }
  writeHead(status: number, headers?: Record<string, string | number | readonly string[]>): this {
    this.statusCode = status
    if (headers) for (const [k, v] of Object.entries(headers)) this.headers.set(k.toLowerCase(), v)
    this.markHeadersSent()
    return this
  }
  write(chunk: string | Uint8Array): boolean {
    this.markHeadersSent()
    if (this.closed || this.destroyed || this.bodyStream.destroyed) {
      queueMicrotask(() => {
        if (this.listenerCount('error') > 0) {
          this.emit('error', Object.assign(new Error('client aborted'), { code: 'ECONNRESET', name: 'AbortError' }))
        }
      })
      return false
    }
    this.onActivity?.()
    const buf = Buffer.isBuffer(chunk) ? chunk : typeof chunk === 'string' ? Buffer.from(chunk, 'utf8') : Buffer.from(chunk)
    return this.bodyStream.write(buf)
  }
  end(chunk?: string | Uint8Array): this {
    this.markHeadersSent()
    if (!this.writableEnded) {
      this.writableEnded = true
      this.closed = true
      if (!this.bodyStream.destroyed) {
        if (chunk !== undefined) {
          const buf = Buffer.isBuffer(chunk) ? chunk : typeof chunk === 'string' ? Buffer.from(chunk, 'utf8') : Buffer.from(chunk)
          this.bodyStream.end(buf)
        } else {
          this.bodyStream.end()
        }
      }
      this.emit('finish')
      this.emit('close')
    }
    return this
  }
  destroy(): this {
    if (!this.destroyed) {
      this.destroyed = true
      this.closed = true
      this.markHeadersSent()
      const abortErr = Object.assign(new Error('client aborted'), { code: 'ECONNRESET', name: 'AbortError' })
      if (this.listenerCount('error') > 0) {
        this.emit('error', abortErr)
      }
      if (!this.bodyStream.destroyed) {
        this.bodyStream.destroy(abortErr)
      }
      this.emit('close')
    }
    return this
  }
  private markHeadersSent(): void {
    if (!this.headersSent) { this.headersSent = true; this.resolveHeadersReady() }
  }
  async *[Symbol.asyncIterator](): AsyncGenerator<Buffer> {
    try {
      for await (const chunk of this.bodyStream) {
        yield Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk as Uint8Array)
      }
    } catch (err) {
      if (!this.destroyed) throw err
    }
  }
}

function createMemoryProxyReq(bodyJson: string, requestId: string): IncomingMessage {
  const buf = Buffer.from(bodyJson, 'utf8')
  const stream = Readable.from([buf]) as IncomingMessage
  stream.method = 'POST'
  stream.url = '/v1/messages'
  stream.headers = {
    host: 'sites-visitor-ai.internal', 'content-type': 'application/json',
    'content-length': String(buf.length), 'anthropic-version': ANTHROPIC_VERSION, 'x-request-id': requestId,
  }
  stream.complete = true
  Object.defineProperty(stream, 'aborted', { value: false, writable: true, configurable: true })
  Object.defineProperty(stream, 'socket', { value: { remoteAddress: '127.0.0.1' }, configurable: true })
  return stream
}

function asServerResponse(res: MemoryProxyResponse): ServerResponse {
  const emitter: EventEmitter = res
  return emitter as ServerResponse
}

function buildAnthropicMessagesBody(req: SiteVisitorAiRequest, defaultModel: string): Record<string, unknown> {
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
  const estimatedInputTokens = estimateInputTokens({
    model,
    max_tokens: 1,
    messages: chatMessages,
    ...(system !== undefined ? { system } : {}),
  })
  const body: Record<string, unknown> = {
    model,
    max_tokens: resolveVisitorMaxTokens(model, req.maxTokens, estimatedInputTokens),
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

interface ParsedSseEvent { event: string; data: Record<string, unknown> }
interface OpenAiBridgeState {
  chatId: string; created: number; model: string; sentRole: boolean
  collectParts: boolean
  textParts: string[]; reasoningParts: string[]
  collectedBytes: number; maxJsonContentBytes?: number; contentLimitExceeded?: boolean
  finishReason: string; inputTokens: number; outputTokens: number; streamError?: string
}

function mapStopReason(raw: unknown): string {
  return raw === 'max_tokens' ? 'length' : raw === 'tool_use' ? 'tool_calls' : 'stop'
}

function readTokenCount(usage: unknown, field: string): number | null {
  if (!usage || typeof usage !== 'object') return null
  const v = (usage as Record<string, unknown>)[field]
  return typeof v === 'number' && Number.isFinite(v) && v >= 0 ? v : null
}

function parseAnthropicSseBlock(block: string): ParsedSseEvent | null {
  let event = ''
  const dataLines: string[] = []
  for (const line of block.split('\n')) {
    if (line.startsWith('event:')) event = line.slice(6).trim()
    else if (line.startsWith('data:')) dataLines.push(line.slice(5).trimStart())
  }
  const raw = dataLines.join('\n')
  if (!raw || raw === '[DONE]') return null
  try {
    const parsed = JSON.parse(raw) as unknown
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return null
    const obj = parsed as Record<string, unknown>
    return { event: event || (typeof obj.type === 'string' ? obj.type : ''), data: obj }
  } catch {
    return null
  }
}

function formatOpenAiChunk(
  state: OpenAiBridgeState,
  delta: Record<string, unknown>,
  finishReason: string | null,
  includeUsage = false,
): string {
  const payload: Record<string, unknown> = {
    id: state.chatId,
    object: 'chat.completion.chunk',
    created: state.created,
    model: state.model,
    choices: [{ index: 0, delta, finish_reason: finishReason }],
  }
  if (includeUsage) {
    payload.usage = {
      prompt_tokens: state.inputTokens,
      completion_tokens: state.outputTokens,
      total_tokens: state.inputTokens + state.outputTokens,
    }
  }
  return `data: ${JSON.stringify(payload)}\n\n`
}

function applyMessageStart(state: OpenAiBridgeState, data: Record<string, unknown>): string[] {
  const msg = data.message as Record<string, unknown> | undefined
  if (typeof msg?.id === 'string' && msg.id) state.chatId = `chatcmpl-${msg.id}`
  if (typeof msg?.model === 'string' && msg.model) state.model = msg.model
  const inTok = readTokenCount(msg?.usage, 'input_tokens')
  if (inTok !== null) state.inputTokens = inTok
  if (state.sentRole) return []
  state.sentRole = true
  return [formatOpenAiChunk(state, { role: 'assistant', content: '' }, null)]
}

function recordCollectedPart(state: OpenAiBridgeState, bucket: string[], chunk: string): void {
  if (!state.collectParts) return
  state.collectedBytes += Buffer.byteLength(chunk, 'utf8')
  if (state.maxJsonContentBytes !== undefined && state.collectedBytes > state.maxJsonContentBytes) {
    state.contentLimitExceeded = true
    return
  }
  bucket.push(chunk)
}

function applyContentDelta(state: OpenAiBridgeState, data: Record<string, unknown>): string[] {
  const delta = data.delta as Record<string, unknown> | undefined
  if (delta?.type === 'text_delta' && typeof delta.text === 'string' && delta.text) {
    recordCollectedPart(state, state.textParts, delta.text)
    if (!state.collectParts) {
      const chunkDelta = state.sentRole ? { content: delta.text } : { role: 'assistant', content: delta.text }
      state.sentRole = true
      return [formatOpenAiChunk(state, chunkDelta, null)]
    }
    return []
  }
  if (delta?.type === 'thinking_delta' && typeof delta.thinking === 'string' && delta.thinking) {
    recordCollectedPart(state, state.reasoningParts, delta.thinking)
    if (!state.collectParts) {
      const chunkDelta = state.sentRole
        ? { reasoning_content: delta.thinking }
        : { role: 'assistant', reasoning_content: delta.thinking }
      state.sentRole = true
      return [formatOpenAiChunk(state, chunkDelta, null)]
    }
    return []
  }
  return []
}

function applyMessageDelta(state: OpenAiBridgeState, data: Record<string, unknown>): void {
  const delta = data.delta as Record<string, unknown> | undefined
  if (delta?.stop_reason !== undefined) state.finishReason = mapStopReason(delta.stop_reason)
  const inTok = readTokenCount(data.usage, 'input_tokens')
  const outTok = readTokenCount(data.usage, 'output_tokens')
  if (inTok !== null) state.inputTokens = inTok
  if (outTok !== null) state.outputTokens = outTok
}

function applyAnthropicEvent(state: OpenAiBridgeState, ev: ParsedSseEvent): string[] {
  if (ev.event === 'message_start') return applyMessageStart(state, ev.data)
  if (ev.event === 'content_block_delta') return applyContentDelta(state, ev.data)
  if (ev.event === 'message_delta') { applyMessageDelta(state, ev.data); return [] }
  if (ev.event === 'error') {
    const errObj = ev.data.error as Record<string, unknown> | undefined
    state.streamError = typeof errObj?.message === 'string' ? errObj.message : 'upstream stream interrupted'
  }
  return []
}

async function readAllBuffers(res: MemoryProxyResponse): Promise<Buffer> {
  const chunks: Buffer[] = []
  for await (const chunk of res) chunks.push(chunk)
  return Buffer.concat(chunks)
}

function parseErrorJson(raw: Buffer, status: number): Record<string, unknown> {
  const fallback = { error: { code: 'VISITOR_AI_ERROR', message: `upstream returned HTTP ${status}` } }
  try {
    const parsed = JSON.parse(raw.toString('utf8')) as unknown
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) return parsed as Record<string, unknown>
    return fallback
  } catch {
    return fallback
  }
}

interface ActiveVisitorCallContext {
  signal: AbortSignal
  onActivity: () => void
}

function appendNormalizedSseChunk(
  state: { buf: string; pendingCr: boolean },
  decoded: string,
): boolean {
  const combined = state.pendingCr ? `\r${decoded}` : decoded
  if (combined.endsWith('\r')) {
    state.pendingCr = true
    state.buf += combined.slice(0, -1).replace(/\r\n/g, '\n')
  } else {
    state.pendingCr = false
    state.buf += combined.replace(/\r\n/g, '\n')
  }
  return Buffer.byteLength(state.buf, 'utf8') <= MAX_SSE_EVENT_BUFFER_BYTES
}

async function* convertAnthropicStreamToOpenAi(
  res: MemoryProxyResponse,
  state: OpenAiBridgeState,
  proxyDone: Promise<void>,
  cleanupAbort: () => void,
  abortInternal: () => void,
  isTimedOut: () => boolean,
): AsyncGenerator<string> {
  const decoder = new TextDecoder('utf-8')
  const frameBuf = { buf: '', pendingCr: false }
  try {
    for await (const chunk of res) {
      if (!appendNormalizedSseChunk(frameBuf, decoder.decode(chunk, { stream: true }))) {
        state.streamError = 'upstream SSE frame exceeded size limit'
        abortInternal()
        yield `event: error\ndata: ${JSON.stringify({ error: { code: 'UPSTREAM_STREAM_INTERRUPTED', message: state.streamError } })}\n\n`
        return
      }
      let sep = frameBuf.buf.indexOf('\n\n')
      while (sep >= 0) {
        const parsed = parseAnthropicSseBlock(frameBuf.buf.slice(0, sep))
        frameBuf.buf = frameBuf.buf.slice(sep + 2)
        if (parsed) {
          for (const frame of applyAnthropicEvent(state, parsed)) yield frame
          if (state.streamError) {
            abortInternal()
            yield `event: error\ndata: ${JSON.stringify({ error: { code: 'UPSTREAM_STREAM_INTERRUPTED', message: state.streamError } })}\n\n`
            return
          }
        }
        sep = frameBuf.buf.indexOf('\n\n')
      }
    }
    if (isTimedOut()) {
      yield `event: error\ndata: ${JSON.stringify({ error: { code: 'UPSTREAM_TIMEOUT', message: '访客 AI 响应超时' } })}\n\n`
      return
    }
    if (res.destroyed) return
    const tail = `${frameBuf.buf}${frameBuf.pendingCr ? '\r' : ''}${decoder.decode()}`.replace(/\r\n/g, '\n').trim()
    const last = tail ? parseAnthropicSseBlock(tail) : null
    if (last) {
      for (const frame of applyAnthropicEvent(state, last)) yield frame
      if (state.streamError) {
        abortInternal()
        yield `event: error\ndata: ${JSON.stringify({ error: { code: 'UPSTREAM_STREAM_INTERRUPTED', message: state.streamError } })}\n\n`
        return
      }
    }
    if (isTimedOut()) {
      yield `event: error\ndata: ${JSON.stringify({ error: { code: 'UPSTREAM_TIMEOUT', message: '访客 AI 响应超时' } })}\n\n`
      return
    }
    if (res.destroyed) return
    yield formatOpenAiChunk(state, {}, state.finishReason, true)
    yield 'data: [DONE]\n\n'
  } finally {
    if (!res.writableEnded && !res.destroyed) abortInternal()
    cleanupAbort()
    await proxyDone.catch(() => undefined)
  }
}

function buildVisitorProxyHandler(
  deps: SiteVisitorAiAdapterDeps,
  reqToUserId: WeakMap<IncomingMessage, number>,
  reqToSignal: WeakMap<IncomingMessage, AbortSignal>,
  activeContextStore: AsyncLocalStorage<ActiveVisitorCallContext | undefined>,
  log: Logger,
) {
  const identityToAbort = new WeakMap<ProxyIdentity, { req: IncomingMessage; signal?: AbortSignal }>()
  const visitorIdentity: IdentityStrategy = {
    async resolve(req) {
      const extSignal = reqToSignal.get(req)
      if (extSignal?.aborted || req.aborted) {
        throw new IdentityError('CLIENT_ABORTED', 'client aborted')
      }
      const uid = reqToUserId.get(req)
      if (!uid || !Number.isSafeInteger(uid) || uid <= 0) {
        throw new IdentityError('VISITOR_UID_MISSING', 'missing verified site visitor userId')
      }
      const identity: ProxyIdentity = { uid: BigInt(uid), containerId: null }
      identityToAbort.set(identity, { req, signal: extSignal })
      return identity
    },
    async authorize(identity, _pricing, model, requiredEpoch) {
      const abortCtx = identityToAbort.get(identity)
      if (abortCtx?.signal?.aborted || abortCtx?.req.aborted) {
        throw new IdentityError('CLIENT_ABORTED', 'client aborted')
      }
      await authorizeProxyIdentity(
        { pricing: deps.pricing, loadUserModelAuthz: deps.loadUserModelAuthz },
        identity, model, requiredEpoch,
      )
      if (abortCtx?.signal?.aborted || abortCtx?.req.aborted) {
        throw new IdentityError('CLIENT_ABORTED', 'client aborted')
      }
    },
  }
  const baseFetch = deps.fetchImpl ?? fetch
  const abortAwareFetch: typeof fetch = async (input, init) => {
    const ctx = activeContextStore.getStore()
    const extSignal = ctx?.signal
    if (extSignal?.aborted) {
      throw new DOMException('The operation was aborted', 'AbortError')
    }
    const resp = !extSignal
      ? await baseFetch(input, init)
      : await baseFetch(input, {
        ...init,
        signal: (() => {
          const signals = [init?.signal, extSignal].filter((s): s is AbortSignal => Boolean(s))
          return signals.length > 1 ? AbortSignal.any(signals) : signals[0]
        })(),
      })
    if (!ctx?.onActivity) return resp
    ctx.onActivity()
    if (!resp.body) return resp
    const onActivity = ctx.onActivity
    const tapped = resp.body.pipeThrough(new TransformStream<Uint8Array, Uint8Array>({
      transform(chunk, controller) {
        onActivity()
        controller.enqueue(chunk)
      },
    }))
    return new Response(tapped, {
      status: resp.status,
      statusText: resp.statusText,
      headers: resp.headers,
    })
  }
  const staticKeys = deps.staticProviderKeys ?? (deps.cfg ? staticProviderKeysFromConfig(deps.cfg) : undefined)
  const platformSecret = deps.cfg?.PLATFORM_HMAC_SECRET
  return makeAnthropicProxyHandler({
    pgPool: deps.pgPool,
    pricing: deps.pricing,
    preCheckRedis: deps.preCheckRedis,
    scheduler: deps.scheduler,
    identity: visitorIdentity,
    loadUserModelAuthz: deps.loadUserModelAuthz,
    rateLimitRedis: deps.rateLimitRedis,
    ...(deps.healthTracker ? { refreshDeps: { health: deps.healthTracker, triggerCodexDisableFanout: deps.triggerCodexDisableFanout } } : {}),
    broadcastToUser: deps.broadcastToUser,
    appendCostCredits: deps.appendCostCredits,
    staticProviderKeys: staticKeys,
    ...(deps.apiKeyPoolEnabled !== undefined ? { apiKeyPoolEnabled: deps.apiKeyPoolEnabled } : deps.cfg ? { apiKeyPoolEnabled: true } : {}),
    ...(platformSecret ? { platformContextLoader: ISOLATED_SITE_CONTEXT_LOADER, platformServerSecret: platformSecret } : {}),
    getPhase6AccountUuidEnforce,
    getSessionPinMode,
    listEnabledAccountGroupsForModel: listEnabledGroupsForModel,
    fetchImpl: abortAwareFetch,
    upstreamEndpoint: deps.upstreamEndpoint,
    maxConcurrentPerUid: deps.maxConcurrentPerUid,
    logger: log,
  })
}

function buildOpenAiJsonResponse(
  state: OpenAiBridgeState,
  timedOut: boolean,
  clientAborted: boolean,
): SiteVisitorAiResult {
  if (state.contentLimitExceeded) {
    return {
      kind: 'json', status: 502,
      body: { error: { code: 'VISITOR_AI_RESPONSE_TOO_LARGE', message: '非流式响应内容超过大小上限，请改用 stream: true' } },
    }
  }
  if (timedOut) {
    return { kind: 'json', status: 504, body: { error: { code: 'UPSTREAM_TIMEOUT', message: '访客 AI 响应超时' } } }
  }
  if (clientAborted) {
    return { kind: 'json', status: 499, body: { error: { code: 'CLIENT_ABORTED', message: '访客请求已取消' } } }
  }
  if (state.streamError) {
    return { kind: 'json', status: 502, body: { error: { code: 'UPSTREAM_STREAM_INTERRUPTED', message: state.streamError } } }
  }
  const reasoningContent = state.reasoningParts.join('')
  const message: Record<string, unknown> = {
    role: 'assistant',
    content: state.textParts.join(''),
    ...(reasoningContent ? { reasoning_content: reasoningContent } : {}),
  }
  return {
    kind: 'json', status: 200,
    body: {
      id: state.chatId, object: 'chat.completion', created: state.created, model: state.model,
      choices: [{ index: 0, message, finish_reason: state.finishReason }],
      usage: { prompt_tokens: state.inputTokens, completion_tokens: state.outputTokens, total_tokens: state.inputTokens + state.outputTokens },
    },
  }
}

function consumeSseBlocksForJson(
  frameBuf: { buf: string; pendingCr: boolean },
  state: OpenAiBridgeState,
  abortInternal: () => void,
): boolean {
  let sep = frameBuf.buf.indexOf('\n\n')
  while (sep >= 0) {
    const parsed = parseAnthropicSseBlock(frameBuf.buf.slice(0, sep))
    frameBuf.buf = frameBuf.buf.slice(sep + 2)
    if (parsed) {
      applyAnthropicEvent(state, parsed)
      if (state.contentLimitExceeded || state.streamError) {
        abortInternal()
        return true
      }
    }
    sep = frameBuf.buf.indexOf('\n\n')
  }
  return false
}

async function collectOpenAiJsonResult(
  fakeRes: MemoryProxyResponse,
  state: OpenAiBridgeState,
  proxyDone: Promise<void>,
  cleanupAbort: () => void,
  abortInternal: () => void,
  isTimedOut: () => boolean,
  isClientAborted: () => boolean,
): Promise<SiteVisitorAiResult> {
  const decoder = new TextDecoder('utf-8')
  const frameBuf = { buf: '', pendingCr: false }
  try {
    for await (const chunk of fakeRes) {
      if (!appendNormalizedSseChunk(frameBuf, decoder.decode(chunk, { stream: true }))) {
        state.streamError = 'upstream SSE frame exceeded size limit'
        abortInternal()
        break
      }
      if (consumeSseBlocksForJson(frameBuf, state, abortInternal)) break
    }
    const stopped = Boolean(state.contentLimitExceeded || state.streamError || isTimedOut() || isClientAborted() || fakeRes.destroyed)
    if (!stopped) {
      const tail = `${frameBuf.buf}${frameBuf.pendingCr ? '\r' : ''}${decoder.decode()}`.replace(/\r\n/g, '\n').trim()
      const last = tail ? parseAnthropicSseBlock(tail) : null
      if (last) applyAnthropicEvent(state, last)
    }
  } finally {
    if (!fakeRes.writableEnded && !fakeRes.destroyed) abortInternal()
    cleanupAbort()
    await proxyDone
  }
  return buildOpenAiJsonResponse(state, isTimedOut(), isClientAborted())
}

interface VisitorChatRuntimeOpts {
  defaultModel: string
  highWaterMarkBytes?: number
  idleTimeoutMs: number
  maxWallMs: number
  maxJsonContentBytes: number
}

function createVisitorCallGuard(
  fakeReq: IncomingMessage,
  opts: VisitorChatRuntimeOpts,
  signal?: AbortSignal,
) {
  const effectiveAc = new AbortController()
  let timedOut = false
  let cleanedUp = false
  let idleTimer: ReturnType<typeof setTimeout> | null = null
  let wallTimer: ReturnType<typeof setTimeout> | null = null
  let fakeResRef: MemoryProxyResponse | null = null

  const triggerAbort = () => {
    if (!effectiveAc.signal.aborted) effectiveAc.abort()
    Object.defineProperty(fakeReq, 'aborted', { value: true, writable: true, configurable: true })
    fakeReq.emit('aborted')
    fakeResRef?.destroy()
  }
  const triggerTimeout = () => {
    if (cleanedUp || effectiveAc.signal.aborted) return
    timedOut = true
    triggerAbort()
  }
  const resetIdleTimer = () => {
    if (cleanedUp || effectiveAc.signal.aborted) return
    if (idleTimer) clearTimeout(idleTimer)
    idleTimer = setTimeout(triggerTimeout, opts.idleTimeoutMs)
    idleTimer.unref()
  }
  const fakeRes = new MemoryProxyResponse(opts.highWaterMarkBytes, resetIdleTimer)
  fakeResRef = fakeRes
  const onClientAbort = () => triggerAbort()
  if (signal?.aborted) onClientAbort()
  else signal?.addEventListener('abort', onClientAbort, { once: true })
  const cleanup = () => {
    cleanedUp = true
    if (idleTimer) { clearTimeout(idleTimer); idleTimer = null }
    if (wallTimer) { clearTimeout(wallTimer); wallTimer = null }
    signal?.removeEventListener('abort', onClientAbort)
  }
  resetIdleTimer()
  wallTimer = setTimeout(triggerTimeout, opts.maxWallMs)
  wallTimer.unref()
  return {
    effectiveAc,
    fakeRes,
    triggerAbort,
    resetIdleTimer,
    cleanup,
    isTimedOut: () => timedOut,
  }
}

function handleVisitorProxyReject(
  err: unknown,
  fakeRes: MemoryProxyResponse,
  aborted: boolean,
  timedOut: boolean,
  requestId: string,
  slug: string,
  log: Logger,
): void {
  if ((err instanceof IdentityError && err.code === 'CLIENT_ABORTED') || aborted) {
    if (fakeRes.headersSent) { fakeRes.end(); return }
    const status = timedOut ? 504 : 499
    const body = timedOut
      ? { error: { code: 'UPSTREAM_TIMEOUT', message: '访客 AI 响应超时' }, request_id: requestId }
      : { error: { code: 'CLIENT_ABORTED', message: '访客请求已取消' }, request_id: requestId }
    fakeRes.writeHead(status, { 'content-type': 'application/json; charset=utf-8' })
    fakeRes.end(JSON.stringify(body))
    return
  }
  log.warn('visitor_ai_proxy_failed', { requestId, slug, err: err instanceof Error ? err.message : String(err) })
  if (fakeRes.headersSent) { fakeRes.end(); return }
  fakeRes.writeHead(502, { 'content-type': 'application/json; charset=utf-8' })
  fakeRes.end(JSON.stringify({ error: { code: 'UPSTREAM_ERROR', message: '访客 AI 上游调用失败' }, request_id: requestId }))
}

async function executeVisitorChat(
  proxyHandler: ReturnType<typeof makeAnthropicProxyHandler>,
  reqToUserId: WeakMap<IncomingMessage, number>,
  reqToSignal: WeakMap<IncomingMessage, AbortSignal>,
  activeContextStore: AsyncLocalStorage<ActiveVisitorCallContext | undefined>,
  opts: VisitorChatRuntimeOpts,
  log: Logger,
  req: SiteVisitorAiRequest,
  signal?: AbortSignal,
): Promise<SiteVisitorAiResult> {
  if (signal?.aborted) {
    return { kind: 'json', status: 499, body: { error: { code: 'CLIENT_ABORTED', message: '访客请求已取消' } } }
  }
  const requestId = `siteai_${randomUUID().replace(/-/g, '')}`
  const anthropicBody = buildAnthropicMessagesBody(req, opts.defaultModel)
  const fakeReq = createMemoryProxyReq(JSON.stringify(anthropicBody), requestId)
  const guard = createVisitorCallGuard(fakeReq, opts, signal)
  reqToUserId.set(fakeReq, req.visitorUserId)
  reqToSignal.set(fakeReq, guard.effectiveAc.signal)

  const proxyDone = activeContextStore
    .run({ signal: guard.effectiveAc.signal, onActivity: guard.resetIdleTimer }, () =>
      proxyHandler(fakeReq, asServerResponse(guard.fakeRes), { hostUuid: 'sites-visitor-ai', boundIp: '127.0.0.1' }),
    )
    .catch((err: unknown) =>
      handleVisitorProxyReject(err, guard.fakeRes, guard.effectiveAc.signal.aborted, guard.isTimedOut(), requestId, req.slug, log),
    )

  await Promise.race([guard.fakeRes.headersReady, proxyDone])
  if (guard.isTimedOut()) {
    guard.cleanup()
    await proxyDone
    return { kind: 'json', status: 504, body: { error: { code: 'UPSTREAM_TIMEOUT', message: '访客 AI 响应超时' } } }
  }
  if (signal?.aborted || guard.fakeRes.destroyed) {
    guard.cleanup()
    await proxyDone
    return { kind: 'json', status: 499, body: { error: { code: 'CLIENT_ABORTED', message: '访客请求已取消' } } }
  }
  if (guard.fakeRes.statusCode >= 400) {
    const rawErr = await readAllBuffers(guard.fakeRes)
    guard.cleanup()
    await proxyDone
    return { kind: 'json', status: guard.fakeRes.statusCode, body: parseErrorJson(rawErr, guard.fakeRes.statusCode) }
  }
  guard.resetIdleTimer()
  const state: OpenAiBridgeState = {
    chatId: `chatcmpl-${requestId}`, created: Math.floor(Date.now() / 1000), model: String(anthropicBody.model),
    sentRole: false, collectParts: !req.stream, textParts: [], reasoningParts: [],
    collectedBytes: 0, maxJsonContentBytes: opts.maxJsonContentBytes,
    finishReason: 'stop', inputTokens: 0, outputTokens: 0,
  }
  if (req.stream) {
    return {
      kind: 'sse', status: 200,
      stream: convertAnthropicStreamToOpenAi(guard.fakeRes, state, proxyDone, guard.cleanup, guard.triggerAbort, guard.isTimedOut),
    }
  }
  return collectOpenAiJsonResult(
    guard.fakeRes, state, proxyDone, guard.cleanup, guard.triggerAbort,
    guard.isTimedOut, () => Boolean(signal?.aborted),
  )
}

export function createSiteVisitorAiPort(deps: SiteVisitorAiAdapterDeps): SiteVisitorAiPort {
  const log = (deps.logger ?? rootLogger).child({ subsys: 'siteVisitorAi' })
  const opts: VisitorChatRuntimeOpts = {
    defaultModel: deps.defaultModel ?? DEFAULT_VISITOR_AI_MODEL,
    highWaterMarkBytes: deps.responseHighWaterMarkBytes,
    idleTimeoutMs: deps.idleTimeoutMs ?? VISITOR_AI_IDLE_TIMEOUT_MS,
    maxWallMs: deps.maxWallMs ?? VISITOR_AI_MAX_WALL_MS,
    maxJsonContentBytes: deps.maxJsonContentBytes ?? VISITOR_AI_MAX_JSON_CONTENT_BYTES,
  }
  const reqToUserId = new WeakMap<IncomingMessage, number>()
  const reqToSignal = new WeakMap<IncomingMessage, AbortSignal>()
  const activeContextStore = new AsyncLocalStorage<ActiveVisitorCallContext | undefined>()
  const proxyHandler = buildVisitorProxyHandler(deps, reqToUserId, reqToSignal, activeContextStore, log)
  return {
    invokeChat: (req, signal) =>
      executeVisitorChat(
        proxyHandler, reqToUserId, reqToSignal, activeContextStore,
        opts, log, req, signal,
      ),
  }
}

export function wireSiteVisitorAiPort(
  sitesService: { enabled: boolean; setVisitorAiPort(port: SiteVisitorAiPort): void },
  deps: SiteVisitorAiAdapterDeps,
): void {
  if (!sitesService.enabled) return
  sitesService.setVisitorAiPort(createSiteVisitorAiPort(deps))
}
