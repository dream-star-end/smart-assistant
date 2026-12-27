/**
 * Cursor Sand inference relay.
 *
 * CCB remains the local agent/tool loop. Its Anthropic Messages calls are
 * translated to Cursor's real Sand surface:
 *   POST https://api2.cursor.sh/aiserver.v1.InferenceService/Stream
 *   x-cursor-client-type: sand
 *   x-cursor-client-source: sand-desktop
 *   x-cursor-client-version: 3.21.12  (Direct opt-in; product default is Box)
 *
 * Product adapter default is Grok Bot Box (`directStream` unset). Direct
 * Stream (account session JWT on api2, 3.21.12 sand-desktop) is opt-in via
 * `OC_CURSOR_SAND_DIRECT_STREAM=1`. Box historically cannot run Opus/Fable
 * (`unavailable for Grok Bot inference`).
 *
 * The relay is loopback-only and route-token scoped. Cursor credentials are
 * read from the root-owned account mount for each auth cache generation and
 * never enter argv, logs, or the child environment.
 */
import { randomBytes, randomUUID } from 'node:crypto'
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http'
import {
  CURSOR_SESSION_CLIENT_VERSION,
  cursorModelById,
  cursorSessionChecksum,
  isCursorMachineId,
  parseTraceIdCandidate,
} from '@openclaude/protocol'
import { type Dispatcher, Agent as UndiciAgent } from 'undici'
import { createLogger } from '../logger.js'
import {
  type CursorSandBoxConnection,
  CursorSandBoxError,
  CursorSandBoxResolver,
  cursorSandBoxHeaders,
} from './cursorSandBox.js'
import {
  dispatchRelayHttpRequest,
  handleOpenInferenceFailure,
  handleRelayTopLevelError,
  handleUpstreamHttpError,
  readCursorApiKey,
  readPrimaryCursorApiKey,
  resolveRelayAccessToken,
} from './cursorSandRelay/httpAndAuth.js'
import {
  type CollectedInferenceResult,
  consumeInferenceFrames,
  runBufferedStreamingPipe,
  runNativeStreamingPipe,
  runNonStreamingPipe,
} from './cursorSandRelay/streamingPipes.js'
import {
  type AnthropicMessage,
  type AnthropicMessagesBody,
  type AnthropicTool,
  DEFAULT_CLIENT_VERSION,
  DEFAULT_UPSTREAM,
  DEFAULT_UPSTREAM_LABEL,
  type JsonObject,
  PASSTHROUGH_FORWARDED_HEADERS,
  type RelayAuthCache,
  type RelayCredentialKind,
  type RelayDeps,
  type RelayPassthrough,
  type ServeMessagesOptions,
  type StreamState,
  applyInferenceFrame,
  assistantHistoryText,
  connectEnvelope,
  contentParts,
  contentText,
  defaultRelayPassthrough,
  getProtocolTypes,
  initialStreamState,
  isSandRoutableModel,
  mergeToolPart,
  nativeInferenceTools,
  protoValue,
  systemMessages,
  toolResultPart,
  upstreamStallMs,
  userHistoryText,
} from './cursorSandRelay/typesAndProto.js'
import {
  CURSOR_SAND_NON_RETRYABLE_SUFFIX,
  CURSOR_SAND_PROMPT_TOO_LONG_PREFIX,
  CURSOR_SAND_UPSTREAM_STALLED,
  CURSOR_SAND_UPSTREAM_TERMINATED,
  type CursorSandServeResult,
  type CursorSandUsage,
  type TerminalEvidence,
  TerminalSession,
  type ToolRecoveryDefinition,
  type UpstreamErrorInfo,
  type UsageEvidence,
  advertisedTools,
  classifyRelayTerminalCode,
  classifyUpstreamReadFailure,
  correctedToolBody,
  cursorSandPromptTooLongMessage,
  describeUpstreamError,
  isCursorSandOverflow,
  isNonRetryableUpstreamReason,
  recoverXmlToolCalls,
  stripNonRetryableMarker,
} from './relayTerminalClassifier.js'

export {
  CURSOR_SAND_NON_RETRYABLE_SUFFIX,
  CURSOR_SAND_PROMPT_TOO_LONG_PREFIX,
  CURSOR_SAND_UPSTREAM_STALLED,
  CURSOR_SAND_UPSTREAM_TERMINATED,
  DEFAULT_UPSTREAM_LABEL,
  PASSTHROUGH_FORWARDED_HEADERS,
  classifyRelayTerminalCode,
  classifyUpstreamReadFailure,
  cursorSandPromptTooLongMessage,
  defaultRelayPassthrough,
  describeUpstreamError,
  isCursorSandOverflow,
  isNonRetryableUpstreamReason,
  isSandRoutableModel,
  readCursorApiKey,
  readPrimaryCursorApiKey,
  recoverXmlToolCalls,
  stripNonRetryableMarker,
}

export type {
  CursorSandServeResult,
  CursorSandUsage,
  RelayCredentialKind,
  RelayPassthrough,
  ServeMessagesOptions,
  TerminalEvidence,
  ToolRecoveryDefinition,
  UpstreamErrorInfo,
  UsageEvidence,
}

const log = createLogger({ module: 'cursorSandRelay' })

/** Cursor 3.21.12 Sand desktop identity. Direct api2 Stream accepts Claude
 * families with this pair; Grok Bot 0.24.0/0.44.0 Box does not. */
export const CURSOR_SAND_DIRECT_CLIENT_VERSION = '3.21.12'
export const CURSOR_SAND_DIRECT_CLIENT_SOURCE = 'sand-desktop'

// ── Baselined limits (stay in cursorSandRelay.ts for hard-limit baseline stability) ──
const UPSTREAM_HEADERS_TIMEOUT_MS = 10 * 60_000
const MAX_BODY_BYTES = 16 * 1024 * 1024

let sandUpstreamDispatcher: Dispatcher | null = null
function upstreamDispatcher(): Dispatcher {
  if (!sandUpstreamDispatcher) {
    sandUpstreamDispatcher = new UndiciAgent({
      headersTimeout: UPSTREAM_HEADERS_TIMEOUT_MS,
      // Liveness is enforced by the relay's stall watchdog (see consumeInferenceFrames),
      // not by a fixed per-chunk deadline that ignores our own SSE pings.
      bodyTimeout: 0,
      keepAliveTimeout: 30_000,
    })
  }
  return sandUpstreamDispatcher
}

function inferenceTools(tools: unknown): JsonObject[] {
  if (!Array.isArray(tools)) return []
  return tools.flatMap((raw) => {
    if (!raw || typeof raw !== 'object') return []
    const tool = raw as AnthropicTool
    if (typeof tool.name !== 'string' || !tool.name) return []
    const schema =
      tool.input_schema && typeof tool.input_schema === 'object'
        ? tool.input_schema
        : { type: 'object', properties: {} }
    return [
      {
        name: tool.name,
        description: typeof tool.description === 'string' ? tool.description : '',
        parameters: {
          fields: {
            jsonSchema: protoValue(schema),
          },
        },
      },
    ]
  })
}

function translateMessages(messages: unknown, nativeTools: boolean): JsonObject[] {
  if (!Array.isArray(messages)) return []
  const out: JsonObject[] = []
  const toolNames = new Map<string, string>()
  if (nativeTools) {
    for (const raw of messages) {
      if (!raw || typeof raw !== 'object') continue
      const message = raw as AnthropicMessage
      if (message.role !== 'assistant' || !Array.isArray(message.content)) continue
      for (const block of message.content) {
        if (!block || typeof block !== 'object') continue
        const record = block as JsonObject
        if (
          record.type === 'tool_use' &&
          typeof record.id === 'string' &&
          typeof record.name === 'string'
        ) {
          toolNames.set(record.id, record.name)
        }
      }
    }
  }
  for (const raw of messages) {
    if (!raw || typeof raw !== 'object') continue
    const message = raw as AnthropicMessage
    if (message.role === 'assistant') {
      if (nativeTools && Array.isArray(message.content)) {
        const text = message.content
          .flatMap((block) => {
            if (!block || typeof block !== 'object') return []
            const record = block as JsonObject
            return record.type === 'text' && typeof record.text === 'string' ? [record.text] : []
          })
          .join('\n')
        const toolCalls = message.content.flatMap((block) => {
          if (!block || typeof block !== 'object') return []
          const record = block as JsonObject
          if (
            record.type !== 'tool_use' ||
            typeof record.id !== 'string' ||
            typeof record.name !== 'string'
          ) {
            return []
          }
          return [
            {
              toolCallId: record.id,
              toolName: record.name,
              rawToolCallArgs: JSON.stringify(record.input ?? {}),
            },
          ]
        })
        if (text || toolCalls.length > 0) {
          out.push({
            role: 2,
            ...(text ? { text } : {}),
            ...(toolCalls.length ? { toolCalls } : {}),
          })
        }
        continue
      }
      const text = assistantHistoryText(message.content)
      if (text) out.push({ role: 2, text })
      continue
    }
    if (message.role !== 'user') continue
    if (nativeTools && Array.isArray(message.content)) {
      const userBlocks: JsonObject[] = []
      for (const block of message.content) {
        if (!block || typeof block !== 'object') continue
        const record = block as JsonObject
        if (record.type === 'tool_result' && typeof record.tool_use_id === 'string') {
          out.push({
            role: 3,
            toolContent: {
              parts: [toolResultPart(record, toolNames.get(record.tool_use_id) ?? '')],
            },
          })
          continue
        }
        userBlocks.push(record)
      }
      const parts = contentParts(userBlocks)
      const hasMedia = parts.some((part) => 'image' in part || 'file' in part)
      if (hasMedia) out.push({ role: 1, parts: { parts } })
      else {
        const text = contentText(userBlocks)
        if (text) out.push({ role: 1, text })
      }
      continue
    }
    const text = userHistoryText(message.content)
    const parts = contentParts(message.content)
    const hasMedia = parts.some((part) => 'image' in part || 'file' in part)
    if (hasMedia) {
      if (text) parts.unshift({ text: { text } })
      out.push({ role: 1, parts: { parts } })
    } else if (text) out.push({ role: 1, text })
  }
  return out
}

export function encodeCursorSandRequest(body: AnthropicMessagesBody): {
  bytes: Uint8Array
  upstreamModel: string
  invocationId: string
} {
  if (typeof body.model !== 'string' || !body.model) throw new Error('CURSOR_SAND_MODEL_REQUIRED')
  const model = cursorModelById(body.model)
  if (!model?.upstreamModel) {
    throw new Error(`CURSOR_SAND_MODEL_NOT_SUPPORTED:${body.model}`)
  }
  const invocationId = randomUUID()
  const useNativeTools = nativeInferenceTools(model.upstreamModel)
  const messages = [
    ...systemMessages(body.system, body.tools, useNativeTools),
    ...translateMessages(body.messages, useNativeTools),
  ]
  if (messages.length === 0) throw new Error('CURSOR_SAND_MESSAGES_REQUIRED')
  const requestedModel: JsonObject = {
    modelId: model.upstreamModel,
    builtInModel: true,
  }
  const { request } = getProtocolTypes()
  const payload = request
    .encode(
      request.fromObject({
        messages,
        tools: useNativeTools ? inferenceTools(body.tools) : [],
        modelConfig: {
          maxTokens:
            typeof body.max_tokens === 'number' ? Math.max(1, Math.floor(body.max_tokens)) : 4096,
          ...(typeof body.temperature === 'number' ? { temperature: body.temperature } : {}),
          ...(typeof body.top_p === 'number' ? { topP: body.top_p } : {}),
          ...(Array.isArray(body.stop_sequences)
            ? {
                stopSequences: body.stop_sequences.filter(
                  (x): x is string => typeof x === 'string',
                ),
              }
            : {}),
        },
        modelId: model.upstreamModel,
        requestedModel,
        invocationId,
        conversationId: randomUUID(),
      }),
    )
    .finish()
  return { bytes: payload, upstreamModel: model.upstreamModel, invocationId }
}

export abstract class CursorSandRelay {
  protected abstract onConfigChanged(): void

  private readonly deps: Required<
    Pick<
      RelayDeps,
      'fetchImpl' | 'readApiKey' | 'upstreamBaseUrl' | 'clientVersion' | 'now' | 'upstreamStallMs'
    >
  >
  private readonly credentialKind: RelayCredentialKind
  /** Persisted machine id for `session` credentials; never regenerated. */
  private readonly machineId: string | null
  private readonly routeToken = randomBytes(32).toString('hex')
  private server: Server | null = null
  private origin: string | null = null
  private authCache: RelayAuthCache | null = null
  private readonly activeRequests = new Set<AbortController>()
  private readonly onRequestForTest?: (body: AnthropicMessagesBody) => void
  private readonly onRawTextForTest?: (text: string, attempt: number) => void
  private readonly passthrough: RelayPassthrough | null
  private readonly upstreamLabel: string
  private readonly boxResolver?: CursorSandBoxResolver
  private readonly directStream: boolean
  private readonly boxResponses = new WeakMap<Response, CursorSandBoxConnection>()
  private readonly requestStats = {
    messages: 0,
    inferenceAttempts: 0,
    toolCorrections: 0,
    passthroughAttempts: 0,
  }
  /** The running turn's canonical trace (OCV5-596). This relay serves one session, one turn at a time. */
  private traceId: string | undefined

  /** Set per turn by the adapter; an invalid value is dropped (trace is observation, not a credential). */
  setTraceId(traceId: string | undefined): void {
    const trace = traceId === undefined ? undefined : parseTraceIdCandidate(traceId)
    this.traceId = trace?.ok ? trace.traceId : undefined
  }

  private traceFields(): { traceId?: string } {
    return this.traceId ? { traceId: this.traceId } : {}
  }

  /** Non-secret counters for an isolated live smoke; never exposes request bodies or tickets. */
  getRequestStats(): Readonly<{
    messages: number
    inferenceAttempts: number
    toolCorrections: number
    passthroughAttempts: number
  }> {
    return { ...this.requestStats }
  }

  constructor(deps: RelayDeps = {}) {
    this.credentialKind = deps.credentialKind ?? 'api_key'
    this.upstreamLabel = deps.upstreamLabel?.trim() || DEFAULT_UPSTREAM_LABEL
    if (this.credentialKind === 'session') {
      // Fail closed at construction: a session slot without its persisted
      // machine id would either be rejected upstream or, worse, tempt a
      // per-request regeneration that trips Cursor's "Too many computers".
      if (!isCursorMachineId(deps.machineId)) {
        throw new Error('CURSOR_SAND_SESSION_MACHINE_ID_INVALID')
      }
      this.machineId = deps.machineId
    } else {
      this.machineId = null
    }
    this.deps = {
      fetchImpl: deps.fetchImpl ?? fetch,
      readApiKey:
        deps.readApiKey ??
        (() =>
          readCursorApiKey(
            deps.credentialName ?? 'api-key',
            deps.poolGeneration,
            deps.keyFingerprint,
          )),
      upstreamBaseUrl: (deps.upstreamBaseUrl ?? DEFAULT_UPSTREAM).replace(/\/+$/, ''),
      clientVersion:
        deps.clientVersion ??
        (deps.directStream
          ? CURSOR_SAND_DIRECT_CLIENT_VERSION
          : this.credentialKind === 'session'
            ? CURSOR_SESSION_CLIENT_VERSION
            : DEFAULT_CLIENT_VERSION),
      now: deps.now ?? Date.now,
      upstreamStallMs: deps.upstreamStallMs ?? upstreamStallMs(),
    }
    this.directStream = deps.directStream === true
    if (deps.boxAccountId !== undefined) {
      this.boxResolver = new CursorSandBoxResolver({
        accountId: deps.boxAccountId,
        credentialKind: this.credentialKind,
        fetchImpl: (url, init) => this.fetchUpstream(url, init),
        readPolicy: deps.readBoxPolicy,
        now: this.deps.now,
      })
    }
    this.onRequestForTest = deps.onRequestForTest
    this.onRawTextForTest = deps.onRawTextForTest
    this.passthrough =
      deps.passthrough === undefined ? defaultRelayPassthrough() : deps.passthrough
  }

  async start(): Promise<string> {
    if (this.origin) return `${this.origin}/route/${this.routeToken}`
    const server = createServer((req, res) => {
      void this.handle(req, res).catch(async (error: unknown) => {
        await handleRelayTopLevelError(res, error, this.upstreamLabel, this.traceFields())
      })
    })
    await new Promise<void>((resolvePromise, reject) => {
      server.once('error', reject)
      server.listen(0, '127.0.0.1', () => resolvePromise())
    })
    const address = server.address()
    if (!address || typeof address === 'string') {
      server.close()
      throw new Error('CURSOR_SAND_RELAY_BIND_FAILED')
    }
    this.server = server
    this.origin = `http://127.0.0.1:${address.port}`
    return `${this.origin}/route/${this.routeToken}`
  }

  async close(): Promise<void> {
    const server = this.server
    this.server = null
    this.origin = null
    this.authCache = null
    this.boxResolver?.clear()
    for (const controller of this.activeRequests) controller.abort()
    this.activeRequests.clear()
    if (!server) return
    await new Promise<void>((resolvePromise) => server.close(() => resolvePromise()))
  }

  private async handle(req: IncomingMessage, res: ServerResponse): Promise<void> {
    await dispatchRelayHttpRequest({
      onConfigChanged: () => this.onConfigChanged(),
      req,
      res,
      routeToken: this.routeToken,
      maxBodyBytes: MAX_BODY_BYTES,
      activeRequests: this.activeRequests,
      passthrough: this.passthrough,
      fetchImpl: this.deps.fetchImpl,
      traceId: this.traceId,
      traceFields: this.traceFields(),
      onPassthroughAttempt: () => {
        this.requestStats.passthroughAttempts++
      },
      onSandMessages: async (body, response, signal) => {
        await this.handleMessages(body, response, signal)
      },
    })
  }

  private async accessToken(signal?: AbortSignal): Promise<string> {
    const resolved = await resolveRelayAccessToken({
      readApiKey: this.deps.readApiKey,
      credentialKind: this.credentialKind,
      upstreamBaseUrl: this.deps.upstreamBaseUrl,
      fetchImpl: this.deps.fetchImpl,
      now: this.deps.now,
      authCache: this.authCache,
      signal,
    })
    this.authCache = resolved.authCache
    return resolved.accessToken
  }

  private fetchUpstream(url: string, init: RequestInit): Promise<Response> {
    const request: RequestInit & { dispatcher?: Dispatcher } = { ...init }
    if (this.deps.fetchImpl === fetch) request.dispatcher = upstreamDispatcher()
    return this.deps.fetchImpl(url, request)
  }

  private async openInference(
    body: AnthropicMessagesBody,
    signal: AbortSignal,
  ): Promise<{ response: Response; upstreamModel: string }> {
    const { bytes, upstreamModel, invocationId } = encodeCursorSandRequest(body)
    const token = await this.accessToken(signal)
    const headers: Record<string, string> = {
      authorization: `Bearer ${token}`,
      'content-type': 'application/connect+proto',
      'connect-protocol-version': '1',
      'x-cursor-client-type': 'sand',
      'x-cursor-client-source': CURSOR_SAND_DIRECT_CLIENT_SOURCE,
      'x-cursor-client-version': this.deps.clientVersion,
      'x-ghost-mode': 'true',
      'x-request-id': invocationId,
      'x-session-id': randomUUID(),
    }
    if (this.credentialKind === 'session' && this.machineId !== null) {
      headers['x-cursor-checksum'] = cursorSessionChecksum(this.machineId, this.deps.now())
    }
    const init: RequestInit & { dispatcher?: Dispatcher } = {
      method: 'POST',
      headers,
      body: new Uint8Array(connectEnvelope(bytes)),
      signal,
    }
    const box = this.directStream ? null : await this.boxResolver?.resolve(token, this.machineId, signal)
    let response: Response
    try {
      this.requestStats.inferenceAttempts++
      response = await this.fetchUpstream(
        box?.url ?? `${this.deps.upstreamBaseUrl}/aiserver.v1.InferenceService/Stream`,
        box ? { ...init, headers: cursorSandBoxHeaders(box, headers), redirect: 'error' } : init,
      )
    } catch (error) {
      if (box) throw new CursorSandBoxError('STREAM_FAILED')
      throw error
    }
    if (box) {
      const rejected = response.status === 401 || response.status === 403
      const busy =
        response.status === 429 && response.headers.get('x-oc-sand-box-upstream') !== '1'
      const unavailable = response.status === 404 || response.status >= 500 || !response.body
      if (rejected || busy || unavailable) {
        if (rejected) this.boxResolver!.invalidate(box)
        await response.body?.cancel().catch((err: unknown) => {
          log.debug('cursor sand box response cancel ignored', {
            error: err instanceof Error ? err.message : String(err),
            ...this.traceFields(),
          })
        })
        throw new CursorSandBoxError(
          rejected
            ? 'CONNECTION_REJECTED'
            : busy
              ? 'BUSY'
              : response.status === 404
                ? 'RELAY_NOT_READY'
                : 'UPSTREAM_FAILED',
        )
      }
      this.boxResponses.set(response, box)
    }
    return { response, upstreamModel }
  }

  private async handleMessages(
    body: AnthropicMessagesBody,
    res: ServerResponse,
    signal: AbortSignal,
    options: ServeMessagesOptions = {},
  ): Promise<CursorSandServeResult> {
    const terminal = new TerminalSession(options.onTerminal)
    this.onRequestForTest?.(structuredClone(body))
    this.requestStats.messages++
    let opened: { response: Response; upstreamModel: string }
    try {
      opened = await this.openInference(body, signal)
    } catch (error: unknown) {
      return handleOpenInferenceFailure({
        error,
        res,
        terminal,
        credentialKind: this.credentialKind,
        upstreamLabel: this.upstreamLabel,
        traceFields: this.traceFields(),
      })
    }
    const upstream = opened.response
    if (!upstream.ok || !upstream.body) {
      // Never applied to credential exchange, in-stream errors or the tool-correction request.
      if ((upstream.status === 429 || upstream.status === 402) && options.onInitialRefusal &&
          !signal.aborted && !res.headersSent && !res.writableEnded && !res.destroyed) {
        const alternate = await options.onInitialRefusal(upstream)
        if (alternate) return alternate
      }
      return handleUpstreamHttpError({
        upstream,
        upstreamModel: opened.upstreamModel,
        res,
        terminal,
        upstreamLabel: this.upstreamLabel,
        traceFields: this.traceFields(),
      })
    }
    const echoModel = options.echoModel ?? opened.upstreamModel
    if (body.stream !== true) {
      return this.pipeNonStreaming(
        upstream,
        opened.upstreamModel,
        echoModel,
        advertisedTools(body.tools),
        res,
        terminal,
      )
    }
    const retryInvalidTool = async (invalidResponse: string): Promise<Response> => {
      this.requestStats.toolCorrections++
      const retry = await this.openInference(correctedToolBody(body, invalidResponse), signal)
      if (!retry.response.ok || !retry.response.body) {
        throw new Error(`CURSOR_SAND_RETRY_HTTP_${retry.response.status}`)
      }
      return retry.response
    }
    if (options.bufferedStreaming === true || !nativeInferenceTools(opened.upstreamModel)) {
      return this.pipeStreaming(
        upstream,
        opened.upstreamModel,
        echoModel,
        advertisedTools(body.tools),
        res,
        retryInvalidTool,
        terminal,
      )
    }
    return this.pipeNativeStreaming(
      upstream,
      opened.upstreamModel,
      echoModel,
      advertisedTools(body.tools),
      res,
      retryInvalidTool,
      terminal,
    )
  }

  /**
   * Server-side entry point: serve one Anthropic Messages request on `res`
   * without the loopback listener / route token.
   */
  async serveMessages(
    body: AnthropicMessagesBody,
    res: ServerResponse,
    signal: AbortSignal,
    options: ServeMessagesOptions = {},
  ): Promise<CursorSandServeResult> {
    if (!isSandRoutableModel(body.model)) {
      return { kind: 'rejected', status: 400, reason: 'NOT_SAND_ROUTE', written: false }
    }
    const controller = new AbortController()
    const abort = (): void => controller.abort()
    if (signal.aborted) abort()
    else signal.addEventListener('abort', abort, { once: true })
    this.activeRequests.add(controller)
    try {
      return await this.handleMessages(body, res, controller.signal, options)
    } finally {
      signal.removeEventListener('abort', abort)
      this.activeRequests.delete(controller)
    }
  }

  private async consumeFrames(
    response: Response,
    onFrame: (frame: JsonObject) => void | Promise<void>,
    onEndError: (message: string) => void,
  ): Promise<void> {
    await consumeInferenceFrames({
      response,
      upstreamStallMs: this.deps.upstreamStallMs,
      boxResponses: this.boxResponses,
      boxResolver: this.boxResolver,
      traceFields: this.traceFields(),
      onFrame,
      onEndError,
    })
  }

  private async collectInference(
    upstream: Response,
    into: StreamState = initialStreamState(),
  ): Promise<CollectedInferenceResult> {
    const state = into
    let thinkingSignature = ''
    let streamError: string | null = null
    await this.consumeFrames(
      upstream,
      (frame) =>
        applyInferenceFrame(state, frame, {
          text: () => {},
          thinking: (_text, signature) => {
            if (signature) thinkingSignature = signature
          },
          tool: (part) => {
            mergeToolPart(state.tools, part)
          },
          error: (message) => {
            streamError ??= message
            state.failed = true
          },
        }),
      (message) => {
        streamError ??= message
        state.failed = true
      },
    )
    return { state, thinkingSignature, streamError }
  }

  private pipeHooks() {
    return {
      upstreamLabel: this.upstreamLabel,
      consumeFrames: (
        response: Response,
        onFrame: (frame: JsonObject) => void | Promise<void>,
        onEndError: (message: string) => void,
      ) => this.consumeFrames(response, onFrame, onEndError),
      collectInference: (upstream: Response, into?: StreamState) =>
        this.collectInference(upstream, into),
      onRawTextForTest: this.onRawTextForTest,
    }
  }

  private async pipeNativeStreaming(
    upstream: Response,
    model: string,
    echoModel: string,
    allowedTools: readonly ToolRecoveryDefinition[],
    res: ServerResponse,
    retryInvalidTool: (invalidResponse: string) => Promise<Response>,
    terminal: TerminalSession,
  ): Promise<CursorSandServeResult> {
    return runNativeStreamingPipe(
      { upstream, model, echoModel, allowedTools, res, retryInvalidTool, terminal },
      this.pipeHooks(),
    )
  }

  private async pipeStreaming(
    upstream: Response,
    model: string,
    echoModel: string,
    allowedTools: readonly ToolRecoveryDefinition[],
    res: ServerResponse,
    retryInvalidTool: (invalidResponse: string) => Promise<Response>,
    terminal: TerminalSession,
  ): Promise<CursorSandServeResult> {
    return runBufferedStreamingPipe(
      { upstream, model, echoModel, allowedTools, res, retryInvalidTool, terminal },
      this.pipeHooks(),
    )
  }

  private async pipeNonStreaming(
    upstream: Response,
    model: string,
    echoModel: string,
    allowedTools: readonly ToolRecoveryDefinition[],
    res: ServerResponse,
    terminal: TerminalSession,
  ): Promise<CursorSandServeResult> {
    return runNonStreamingPipe(
      { upstream, model, echoModel, allowedTools, res, terminal },
      this.pipeHooks(),
    )
  }
}
