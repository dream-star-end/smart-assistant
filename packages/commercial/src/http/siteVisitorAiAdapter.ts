import { AsyncLocalStorage } from 'node:async_hooks'
import { randomUUID } from 'node:crypto'
import { EventEmitter } from 'node:events'
import type { IncomingMessage, ServerResponse } from 'node:http'
import { PassThrough, Readable } from 'node:stream'
import type { StaticProviderKeys } from '@openclaude/protocol'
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
import { ANTHROPIC_VERSION, type AnthropicProxyDeps } from './proxy/shared.js'
import { staticProviderKeysFromConfig } from './proxy/staticProviderMeta.js'

export const DEFAULT_VISITOR_AI_MODEL = 'deepseek-v4-flash' // oc-model-chore: hosted-site visitor AI default when caller omits model
const DEFAULT_VISITOR_MAX_TOKENS = 1024
const ISOLATED_SITE_CONTEXT_LOADER: PlatformContextLoader = {
  async load() { return null },
  invalidate() {},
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
  private closed = false
  private resolveHeadersReady!: () => void
  readonly headersReady: Promise<void>

  constructor(highWaterMark = DEFAULT_PROXY_RESPONSE_HWM_BYTES) {
    super()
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
  const body: Record<string, unknown> = {
    model: req.model || defaultModel,
    max_tokens: req.maxTokens ?? DEFAULT_VISITOR_MAX_TOKENS,
    messages: chatMessages,
    stream: true,
    metadata: { session_id: `site:${req.slug}` },
  }
  if (systemParts.length > 0) body.system = systemParts.join('\n\n')
  if (req.temperature !== undefined) body.temperature = req.temperature
  return body
}

interface ParsedSseEvent { event: string; data: Record<string, unknown> }
interface OpenAiBridgeState {
  chatId: string; created: number; model: string; sentRole: boolean
  textParts: string[]; finishReason: string; inputTokens: number; outputTokens: number; streamError?: string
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

function applyContentDelta(state: OpenAiBridgeState, data: Record<string, unknown>): string[] {
  const delta = data.delta as Record<string, unknown> | undefined
  if (delta?.type !== 'text_delta' || typeof delta.text !== 'string' || !delta.text) return []
  state.textParts.push(delta.text)
  const chunkDelta = state.sentRole ? { content: delta.text } : { role: 'assistant', content: delta.text }
  state.sentRole = true
  return [formatOpenAiChunk(state, chunkDelta, null)]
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

async function* convertAnthropicStreamToOpenAi(
  res: MemoryProxyResponse,
  state: OpenAiBridgeState,
  proxyDone: Promise<void>,
  cleanupAbort: () => void,
): AsyncGenerator<string> {
  const decoder = new TextDecoder('utf-8')
  let buf = ''
  try {
    for await (const chunk of res) {
      buf += decoder.decode(chunk, { stream: true }).replace(/\r\n/g, '\n')
      let sep = buf.indexOf('\n\n')
      while (sep >= 0) {
        const parsed = parseAnthropicSseBlock(buf.slice(0, sep))
        buf = buf.slice(sep + 2)
        if (parsed) {
          for (const frame of applyAnthropicEvent(state, parsed)) yield frame
          if (state.streamError) {
            yield `event: error\ndata: ${JSON.stringify({ error: { code: 'UPSTREAM_STREAM_INTERRUPTED', message: state.streamError } })}\n\n`
            return
          }
        }
        sep = buf.indexOf('\n\n')
      }
    }
    const tail = (buf + decoder.decode()).trim()
    const last = tail ? parseAnthropicSseBlock(tail) : null
    if (last) {
      for (const frame of applyAnthropicEvent(state, last)) yield frame
      if (state.streamError) {
        yield `event: error\ndata: ${JSON.stringify({ error: { code: 'UPSTREAM_STREAM_INTERRUPTED', message: state.streamError } })}\n\n`
        return
      }
    }
    if (res.destroyed) return
    yield formatOpenAiChunk(state, {}, state.finishReason, true)
    yield 'data: [DONE]\n\n'
  } finally {
    cleanupAbort()
    await proxyDone.catch(() => undefined)
  }
}

function buildVisitorProxyHandler(
  deps: SiteVisitorAiAdapterDeps,
  reqToUserId: WeakMap<IncomingMessage, number>,
  reqToSignal: WeakMap<IncomingMessage, AbortSignal>,
  activeSignalStore: AsyncLocalStorage<AbortSignal | undefined>,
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
  const abortAwareFetch: typeof fetch = (input, init) => {
    const extSignal = activeSignalStore.getStore()
    if (extSignal?.aborted) {
      return Promise.reject(new DOMException('The operation was aborted', 'AbortError'))
    }
    if (!extSignal) return baseFetch(input, init)
    const signals = [init?.signal, extSignal].filter((s): s is AbortSignal => Boolean(s))
    const mergedSignal = signals.length > 1 ? AbortSignal.any(signals) : signals[0]
    return baseFetch(input, { ...init, signal: mergedSignal })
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

async function collectOpenAiJsonResult(
  fakeRes: MemoryProxyResponse,
  state: OpenAiBridgeState,
  proxyDone: Promise<void>,
  cleanupAbort: () => void,
): Promise<SiteVisitorAiResult> {
  try {
    const rawSse = (await readAllBuffers(fakeRes)).toString('utf8').replace(/\r\n/g, '\n')
    for (const block of rawSse.split('\n\n')) {
      const parsed = parseAnthropicSseBlock(block)
      if (parsed) applyAnthropicEvent(state, parsed)
    }
  } finally {
    cleanupAbort()
    await proxyDone
  }
  if (state.streamError) {
    return { kind: 'json', status: 502, body: { error: { code: 'UPSTREAM_STREAM_INTERRUPTED', message: state.streamError } } }
  }
  return {
    kind: 'json', status: 200,
    body: {
      id: state.chatId, object: 'chat.completion', created: state.created, model: state.model,
      choices: [{ index: 0, message: { role: 'assistant', content: state.textParts.join('') }, finish_reason: state.finishReason }],
      usage: { prompt_tokens: state.inputTokens, completion_tokens: state.outputTokens, total_tokens: state.inputTokens + state.outputTokens },
    },
  }
}

async function executeVisitorChat(
  proxyHandler: ReturnType<typeof makeAnthropicProxyHandler>,
  reqToUserId: WeakMap<IncomingMessage, number>,
  reqToSignal: WeakMap<IncomingMessage, AbortSignal>,
  activeSignalStore: AsyncLocalStorage<AbortSignal | undefined>,
  defaultModel: string,
  highWaterMarkBytes: number | undefined,
  log: Logger,
  req: SiteVisitorAiRequest,
  signal?: AbortSignal,
): Promise<SiteVisitorAiResult> {
  if (signal?.aborted) {
    return { kind: 'json', status: 499, body: { error: { code: 'CLIENT_ABORTED', message: '访客请求已取消' } } }
  }
  const requestId = `siteai_${randomUUID().replace(/-/g, '')}`
  const anthropicBody = buildAnthropicMessagesBody(req, defaultModel)
  const fakeReq = createMemoryProxyReq(JSON.stringify(anthropicBody), requestId)
  const fakeRes = new MemoryProxyResponse(highWaterMarkBytes)
  reqToUserId.set(fakeReq, req.visitorUserId)
  if (signal) reqToSignal.set(fakeReq, signal)
  const onAbort = () => {
    Object.defineProperty(fakeReq, 'aborted', { value: true, writable: true, configurable: true })
    fakeReq.emit('aborted')
    fakeRes.destroy()
  }
  if (signal?.aborted) onAbort()
  else signal?.addEventListener('abort', onAbort, { once: true })
  const cleanupAbort = () => { signal?.removeEventListener('abort', onAbort) }

  const proxyDone = activeSignalStore
    .run(signal, () =>
      proxyHandler(fakeReq, asServerResponse(fakeRes), { hostUuid: 'sites-visitor-ai', boundIp: '127.0.0.1' }),
    )
    .catch((err: unknown) => {
      if ((err instanceof IdentityError && err.code === 'CLIENT_ABORTED') || signal?.aborted) {
        if (fakeRes.headersSent) { fakeRes.end(); return }
        fakeRes.writeHead(499, { 'content-type': 'application/json; charset=utf-8' })
        fakeRes.end(JSON.stringify({ error: { code: 'CLIENT_ABORTED', message: '访客请求已取消' }, request_id: requestId }))
        return
      }
      log.warn('visitor_ai_proxy_failed', { requestId, slug: req.slug, err: err instanceof Error ? err.message : String(err) })
      if (fakeRes.headersSent) { fakeRes.end(); return }
      fakeRes.writeHead(502, { 'content-type': 'application/json; charset=utf-8' })
      fakeRes.end(JSON.stringify({ error: { code: 'UPSTREAM_ERROR', message: '访客 AI 上游调用失败' }, request_id: requestId }))
    })

  await Promise.race([fakeRes.headersReady, proxyDone])
  if (signal?.aborted || fakeRes.destroyed) {
    cleanupAbort()
    await proxyDone
    return { kind: 'json', status: 499, body: { error: { code: 'CLIENT_ABORTED', message: '访客请求已取消' } } }
  }
  if (fakeRes.statusCode >= 400) {
    const rawErr = await readAllBuffers(fakeRes)
    cleanupAbort()
    await proxyDone
    return { kind: 'json', status: fakeRes.statusCode, body: parseErrorJson(rawErr, fakeRes.statusCode) }
  }
  const state: OpenAiBridgeState = {
    chatId: `chatcmpl-${requestId}`, created: Math.floor(Date.now() / 1000), model: String(anthropicBody.model),
    sentRole: false, textParts: [], finishReason: 'stop', inputTokens: 0, outputTokens: 0,
  }
  if (req.stream) {
    return { kind: 'sse', status: 200, stream: convertAnthropicStreamToOpenAi(fakeRes, state, proxyDone, cleanupAbort) }
  }
  return collectOpenAiJsonResult(fakeRes, state, proxyDone, cleanupAbort)
}

export function createSiteVisitorAiPort(deps: SiteVisitorAiAdapterDeps): SiteVisitorAiPort {
  const log = (deps.logger ?? rootLogger).child({ subsys: 'siteVisitorAi' })
  const defaultModel = deps.defaultModel ?? DEFAULT_VISITOR_AI_MODEL
  const reqToUserId = new WeakMap<IncomingMessage, number>()
  const reqToSignal = new WeakMap<IncomingMessage, AbortSignal>()
  const activeSignalStore = new AsyncLocalStorage<AbortSignal | undefined>()
  const proxyHandler = buildVisitorProxyHandler(deps, reqToUserId, reqToSignal, activeSignalStore, log)
  return {
    invokeChat: (req, signal) =>
      executeVisitorChat(
        proxyHandler, reqToUserId, reqToSignal, activeSignalStore,
        defaultModel, deps.responseHighWaterMarkBytes, log, req, signal,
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
