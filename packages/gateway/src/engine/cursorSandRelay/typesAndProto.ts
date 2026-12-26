import { cursorRelaySettings, cursorStallSetting } from '../../gatewayRuntimeSettings.js'
import { randomBytes } from 'node:crypto'
import { once } from 'node:events'
import { existsSync } from 'node:fs'
import type { ServerResponse } from 'node:http'
import { dirname, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { cursorModelById } from '@openclaude/protocol'
// protobufjs is CommonJS. Node's native ESM loader exposes it only through
// `default`; a namespace import works under the TS test loader but becomes
// `{ default: ... }` in the precompiled production gateway.
import protobuf from 'protobufjs'
import {
  AUTHORITY_HEADER,
  LOCAL_CATALOG_HEADER,
  TURN_LEASE_HEADER,
} from '../../contracts/engineCatalogHeaders.js'
import { type CursorSandBoxPolicy, isCursorSandBoxError } from '../cursorSandBox.js'
import {
  CURSOR_SAND_NON_RETRYABLE_SUFFIX,
  CURSOR_SAND_UPSTREAM_STALLED,
  CURSOR_SAND_UPSTREAM_TERMINATED,
  type CursorSandServeResult,
  type TerminalEvidence,
  errorMessage,
  isNonRetryableUpstreamReason,
} from '../relayTerminalClassifier.js'

export const DEFAULT_UPSTREAM = 'https://api2.cursor.sh'
// 8 min: comfortably above the 300s undici default that bit us (so legitimately
// slow ~220k-token prefills are not cut shorter than before) yet bounded, and
// tunable via OPENCLAUDE_CURSOR_SAND_STALL_MS.
export const DEFAULT_UPSTREAM_STALL_MS = 8 * 60_000
export const DEFAULT_CLIENT_VERSION = 'cli-2026.12.10-bbb5732'
export const PING_MS = 5_000
export const DEFAULT_UPSTREAM_LABEL = 'Cursor Sand'

export function upstreamStallMs(): number {
  const raw = Number.parseInt(cursorStallSetting() ?? '', 10)
  return Number.isFinite(raw) && raw >= 30_000 ? raw : DEFAULT_UPSTREAM_STALL_MS
}

export type JsonObject = Record<string, unknown>

export interface AnthropicTool {
  name?: unknown
  description?: unknown
  input_schema?: unknown
}

export interface AnthropicMessage {
  role?: unknown
  content?: unknown
}

export interface AnthropicMessagesBody extends JsonObject {
  model?: unknown
  max_tokens?: unknown
  temperature?: unknown
  top_p?: unknown
  stop_sequences?: unknown
  stream?: unknown
  system?: unknown
  messages?: unknown
  tools?: unknown
}

export type RelayCredentialKind = 'api_key' | 'session'

export interface RelayPassthrough {
  baseUrl: string
  authToken: string
}

export interface RelayDeps {
  fetchImpl?: typeof fetch
  readApiKey?: () => Buffer
  credentialName?: string
  /** Trusted account id from the root selector; external API callers omit it. */
  boxAccountId?: string
  readBoxPolicy?: () => CursorSandBoxPolicy | null
  poolGeneration?: string
  keyFingerprint?: string
  /**
   * `api_key` (default): slot holds a `crsr_` key exchanged via
   * `/auth/exchange_user_api_key`. `session`: slot holds a Cursor account
   * session accessToken (PKCE login) used directly as Bearer together with
   * `x-cursor-checksum` derived from the persisted `machineId`.
   */
  credentialKind?: RelayCredentialKind
  machineId?: string | null
  upstreamBaseUrl?: string
  clientVersion?: string
  /**
   * Skip Grok Bot Box and POST InferenceService/Stream to api2 with the
   * account JWT. Product adapter sets this true. Box tests omit it.
   */
  directStream?: boolean
  now?: () => number
  /** Max silence between upstream frames before the relay gives up (ms). */
  upstreamStallMs?: number
  onRequestForTest?: (body: AnthropicMessagesBody) => void
  onRawTextForTest?: (text: string, attempt: number) => void
  /**
   * Where to send Anthropic-format requests whose `model` is not a Sand
   * route (e.g. CCB sub-agents pinned to `CLAUDE_CODE_SUBAGENT_MODEL`
   * such as glm-5.3-zai). Defaults to the gateway's own internal proxy
   * (`ANTHROPIC_BASE_URL` + `ANTHROPIC_AUTH_TOKEN`); `null` disables.
   */
  passthrough?: RelayPassthrough | null
  /**
   * Human-readable name of the upstream used in client-visible error
   * messages (`"<label> inference failed"`, `"<label> HTTP 502"`, …).
   * Defaults to `'Cursor Sand'` for the in-container CCB path.
   */
  upstreamLabel?: string
}

/** Options for {@link CursorSandRelay.serveMessages}. */
export interface ServeMessagesOptions {
  /**
   * Model id to echo in the Anthropic response (`message_start.message.model`
   * / non-streaming `model`). Defaults to the upstream model id.
   */
  echoModel?: string
  /** External pool only: before any frame or terminal hook. Null preserves the
   * original rejection; an alternate result owns both the response and usage. */
  onInitialRefusal?: (upstream: Response) => Promise<CursorSandServeResult | null>
  /**
   * Optional per-call hook invoked at every terminal exit *before* writing a
   * success `message_stop` / assistant JSON or an error frame.
   */
  onTerminal?: (evidence: TerminalEvidence) => Promise<void>
  /**
   * Force the collect-then-emit streaming pipe. Production Sand routes use the
   * native tool protocol; tests covering the buffered pipe set this.
   */
  bufferedStreaming?: boolean
}

/** Per-turn model-authority headers CCB puts on every upstream request
 *  (`ANTHROPIC_CUSTOM_HEADERS`, see subprocessRunner `_buildAnthropicCustomHeadersEnv`).
 *  Passthrough must carry them to the internal proxy or the egress gate rejects. */
export const PASSTHROUGH_FORWARDED_HEADERS = [
  AUTHORITY_HEADER,
  TURN_LEASE_HEADER,
  LOCAL_CATALOG_HEADER,
] as const

export function defaultRelayPassthrough(
  env: NodeJS.ProcessEnv = cursorRelaySettings(),
): RelayPassthrough | null {
  const baseUrl = env.ANTHROPIC_BASE_URL?.trim().replace(/\/+$/, '')
  const authToken = env.ANTHROPIC_AUTH_TOKEN?.trim()
  if (!baseUrl || !authToken) return null
  return { baseUrl, authToken }
}

/** True when the Sand relay would reject this model (not a concrete Cursor route). */
export function isSandRoutableModel(model: unknown): boolean {
  if (typeof model !== 'string' || !model) return false
  return Boolean(cursorModelById(model)?.upstreamModel)
}

export interface RelayAuthCache {
  fingerprint: string
  accessToken: string
  expiresAt: number
}

export interface ToolStreamState {
  index: number
  contentIndex: number | null
  id: string
  name: string
  args: string
  opened: boolean
  closed: boolean
}

export interface StreamState {
  nextIndex: number
  textIndex: number | null
  thinkingIndex: number | null
  tools: Map<number, ToolStreamState>
  inputTokens: number
  outputTokens: number
  /** From `extendedUsage.cacheReadTokens` (InferenceExtendedUsageInfo.cache_read_tokens).
   * Zero when upstream only sends the legacy `usage` frame. */
  cacheReadTokens: number
  /** From `extendedUsage.cacheWriteTokens` (InferenceExtendedUsageInfo.cache_write_tokens). */
  cacheWriteTokens: number
  /** True once a `usage` / `extendedUsage` frame has been applied this call. */
  usageSeen: boolean
  text: string
  thinking: string
  failed: boolean
  recoveredToolCount: number
}

export function initialStreamState(): StreamState {
  return {
    nextIndex: 0,
    textIndex: null,
    thinkingIndex: null,
    tools: new Map(),
    inputTokens: 0,
    outputTokens: 0,
    cacheReadTokens: 0,
    cacheWriteTokens: 0,
    usageSeen: false,
    text: '',
    thinking: '',
    failed: false,
    recoveredToolCount: 0,
  }
}

export function nextToolIndex(tools: ReadonlyMap<number, ToolStreamState>): number {
  let next = 0
  for (const index of tools.keys()) next = Math.max(next, index + 1)
  return next
}

function toolIndexForPart(
  tools: ReadonlyMap<number, ToolStreamState>,
  part: JsonObject,
): number {
  if (
    typeof part.toolIndex === 'number' &&
    Number.isInteger(part.toolIndex) &&
    part.toolIndex >= 0
  ) {
    return part.toolIndex
  }
  if (typeof part.toolCallId === 'string' && part.toolCallId) {
    for (const [index, tool] of tools) {
      if (tool.id === part.toolCallId) return index
    }
    return nextToolIndex(tools)
  }
  for (const [index, tool] of [...tools].reverse()) {
    if (!tool.closed) return index
  }
  return nextToolIndex(tools)
}

export function mergeToolPart(
  tools: Map<number, ToolStreamState>,
  part: JsonObject,
): ToolStreamState {
  const index = toolIndexForPart(tools, part)
  let tool = tools.get(index)
  if (!tool) {
    tool = {
      index,
      contentIndex: null,
      id:
        typeof part.toolCallId === 'string' && part.toolCallId
          ? part.toolCallId
          : `toolu_${randomBytes(12).toString('hex')}`,
      name: typeof part.toolName === 'string' ? part.toolName : '',
      args: '',
      opened: false,
      closed: false,
    }
    tools.set(index, tool)
  }
  if (typeof part.toolCallId === 'string' && part.toolCallId) tool.id = part.toolCallId
  if (typeof part.toolName === 'string' && part.toolName) tool.name = part.toolName
  if (typeof part.args === 'string' && part.args) {
    if (part.isComplete === true) {
      try {
        JSON.parse(part.args)
        // Current Cursor emits streamed argument fragments followed by one
        // complete JSON snapshot. The snapshot replaces—not appends to—the
        // fragments or Anthropic consumers see `{}` / invalid concatenation.
        tool.args = part.args
      } catch {
        tool.args += part.args
      }
    } else {
      tool.args += part.args
    }
  }
  if (part.isComplete === true) tool.closed = true
  return tool
}

let protocolTypes: { request: protobuf.Type; response: protobuf.Type } | null = null

function resolveProtocolPath(): string {
  const moduleDir = dirname(fileURLToPath(import.meta.url))
  const candidates = [
    resolve(moduleDir, '../cursorSandInference.proto'),
    resolve(moduleDir, 'cursorSandInference.proto'),
    resolve(moduleDir, '../../../src/engine/cursorSandInference.proto'),
    resolve(moduleDir, '../../src/engine/cursorSandInference.proto'),
    resolve(process.cwd(), 'packages/gateway/src/engine/cursorSandInference.proto'),
  ]
  const hit = candidates.find((candidate) => existsSync(candidate))
  if (!hit) throw new Error('CURSOR_SAND_PROTOCOL_UNAVAILABLE')
  return hit
}

export function getProtocolTypes(): { request: protobuf.Type; response: protobuf.Type } {
  if (protocolTypes) return protocolTypes
  const root = protobuf.loadSync(resolveProtocolPath())
  protocolTypes = {
    request: root.lookupType('aiserver.v1.InferenceStreamRequest'),
    response: root.lookupType('aiserver.v1.InferenceStreamResponse'),
  }
  return protocolTypes
}

export function contentText(content: unknown): string {
  if (typeof content === 'string') return content
  if (!Array.isArray(content)) return ''
  return content
    .map((block) => {
      if (!block || typeof block !== 'object') return ''
      const record = block as JsonObject
      if (
        (record.type === 'text' || record.type === 'thinking') &&
        typeof record.text === 'string'
      ) {
        return record.text
      }
      return ''
    })
    .filter(Boolean)
    .join('\n')
}

export function contentParts(content: unknown): JsonObject[] {
  if (!Array.isArray(content)) return []
  const parts: JsonObject[] = []
  for (const raw of content) {
    if (!raw || typeof raw !== 'object') continue
    const block = raw as JsonObject
    if (block.type === 'text' && typeof block.text === 'string') {
      parts.push({ text: { text: block.text } })
      continue
    }
    if (block.type === 'image' && block.source && typeof block.source === 'object') {
      const source = block.source as JsonObject
      if (
        source.type === 'base64' &&
        typeof source.data === 'string' &&
        typeof source.media_type === 'string'
      ) {
        parts.push({ image: { data: source.data, mimeType: source.media_type } })
      }
      continue
    }
    if (block.type === 'document' && block.source && typeof block.source === 'object') {
      const source = block.source as JsonObject
      if (
        source.type === 'base64' &&
        typeof source.data === 'string' &&
        typeof source.media_type === 'string'
      ) {
        parts.push({
          file: {
            data: source.data,
            mediaType: source.media_type,
            filename: String(block.title ?? 'document'),
          },
        })
      }
    }
  }
  return parts
}

export function protoValue(value: unknown): JsonObject {
  if (value === null || value === undefined) return { nullValue: 0 }
  if (typeof value === 'string') return { stringValue: value }
  if (typeof value === 'number') return { numberValue: value }
  if (typeof value === 'boolean') return { boolValue: value }
  if (Array.isArray(value)) return { listValue: { values: value.map(protoValue) } }
  if (typeof value === 'object') {
    return {
      structValue: {
        fields: Object.fromEntries(
          Object.entries(value as JsonObject).map(([key, item]) => [key, protoValue(item)]),
        ),
      },
    }
  }
  return { stringValue: String(value) }
}

/**
 * Encode one Anthropic `tool_result` block as an InferenceToolResultPart.
 */
export function toolResultPart(record: JsonObject, toolName: string): JsonObject {
  const text = contentText(record.content)
  const media = contentParts(record.content).filter((part) => 'image' in part || 'file' in part)
  const part: JsonObject = {
    toolCallId: record.tool_use_id,
    toolName,
    result: protoValue(text || (media.length > 0 ? `[${media.length} attached media part(s)]` : '')),
    isError: record.is_error === true,
  }
  if (media.length > 0) part.experimentalContent = media
  return part
}

export function assistantHistoryText(content: unknown): string {
  if (typeof content === 'string') return content
  if (!Array.isArray(content)) return ''
  const chunks: string[] = []
  for (const raw of content) {
    if (!raw || typeof raw !== 'object') continue
    const block = raw as JsonObject
    if (block.type === 'text' && typeof block.text === 'string') chunks.push(block.text)
    if (block.type === 'thinking' && typeof block.thinking === 'string') {
      chunks.push(`<thinking>${block.thinking}</thinking>`)
    }
    if (block.type === 'tool_use' && typeof block.name === 'string') {
      chunks.push(
        `<tool_use name=${JSON.stringify(block.name)}>${JSON.stringify(block.input ?? {})}</tool_use>`,
      )
    }
  }
  return chunks.join('\n')
}

export function userHistoryText(content: unknown): string {
  if (typeof content === 'string') return content
  if (!Array.isArray(content)) return ''
  const chunks: string[] = []
  for (const raw of content) {
    if (!raw || typeof raw !== 'object') continue
    const block = raw as JsonObject
    if (block.type === 'text' && typeof block.text === 'string') chunks.push(block.text)
    if (block.type === 'tool_result' && typeof block.tool_use_id === 'string') {
      chunks.push(
        `<tool_result id=${JSON.stringify(block.tool_use_id)} error=${block.is_error === true ? 'true' : 'false'}>` +
          `${contentText(block.content)}</tool_result>`,
      )
    }
  }
  return chunks.join('\n')
}

function toolProtocolPrompt(tools: unknown): string {
  if (!Array.isArray(tools) || tools.length === 0) return ''
  const definitions = tools.flatMap((raw) => {
    if (!raw || typeof raw !== 'object') return []
    const tool = raw as AnthropicTool
    if (typeof tool.name !== 'string' || !tool.name) return []
    return [
      {
        name: tool.name,
        description: typeof tool.description === 'string' ? tool.description : '',
        input_schema: tool.input_schema ?? { type: 'object', properties: {} },
      },
    ]
  })
  if (definitions.length === 0) return ''
  return [
    'You have access to the tools listed below.',
    'CRITICAL TOOL PROTOCOL: when a tool is needed, your ENTIRE response must be only one or more control blocks in this exact form with valid JSON and no Markdown fence:',
    '<tool_use name="TOOL_NAME">{"argument":"value"}</tool_use>',
    'Do not add prose before or after a tool block. Do not emit bare JSON, tool_call:, input:, result, or a fabricated tool result.',
    'Use only listed tool names. After emitting a tool call, stop and wait for its real <tool_result>.',
    `TOOLS=${JSON.stringify(definitions)}`,
  ].join('\n')
}

export function nativeInferenceTools(upstreamModel: string): boolean {
  // Every concrete Sand route uses InferenceService's native tool protocol.
  // The wire contract is intentionally guarded by the official Cursor 3.18
  // shape: InferenceAgentTool.parameters is a Struct containing a
  // `jsonSchema` member, not the JSON Schema document at the Struct root.
  return upstreamModel.length > 0
}

export function systemMessages(
  system: unknown,
  tools: unknown,
  nativeTools: boolean,
): JsonObject[] {
  const text = [contentText(system), nativeTools ? '' : toolProtocolPrompt(tools)]
    .filter(Boolean)
    .join('\n\n')
  return text ? [{ role: 4, text }] : []
}

export function connectEnvelope(payload: Uint8Array): Buffer {
  const out = Buffer.allocUnsafe(5 + payload.byteLength)
  out[0] = 0
  out.writeUInt32BE(payload.byteLength, 1)
  Buffer.from(payload).copy(out, 5)
  return out
}

export function sseChunk(event: string, data: unknown): string {
  return `event: ${event}\ndata: ${JSON.stringify(data)}\n\n`
}

export async function emitSse(res: ServerResponse, event: string, data: unknown): Promise<void> {
  if (res.destroyed || res.writableEnded) throw new Error('CURSOR_SAND_DOWNSTREAM_CLOSED')
  if (!res.write(sseChunk(event, data))) await once(res, 'drain')
}

export async function startBlock(
  res: ServerResponse,
  index: number,
  contentBlock: JsonObject,
): Promise<void> {
  await emitSse(res, 'content_block_start', {
    type: 'content_block_start',
    index,
    content_block: contentBlock,
  })
}

export async function stopBlock(res: ServerResponse, index: number): Promise<void> {
  await emitSse(res, 'content_block_stop', { type: 'content_block_stop', index })
}

export function decodeFrame(bytes: Buffer): JsonObject {
  const { response } = getProtocolTypes()
  return response.toObject(response.decode(bytes), {
    defaults: false,
    longs: String,
    oneofs: true,
  }) as JsonObject
}

export function applyInferenceFrame(
  state: StreamState,
  frame: JsonObject,
  handlers: {
    text(text: string): void
    thinking(text: string, signature: string): void
    tool(part: JsonObject): void
    error(message: string): void
  },
): void {
  const kind = typeof frame.response === 'string' ? frame.response : ''
  const value =
    kind && frame[kind] && typeof frame[kind] === 'object' ? (frame[kind] as JsonObject) : {}
  if (kind === 'textPart') {
    const text = typeof value.text === 'string' ? value.text : ''
    state.text += text
    if (text) handlers.text(text)
    return
  }
  if (kind === 'thinkingPart') {
    const text = typeof value.text === 'string' ? value.text : ''
    const signature = typeof value.signature === 'string' ? value.signature : ''
    state.thinking += text
    if (text || signature) handlers.thinking(text, signature)
    return
  }
  if (kind === 'toolCallPart') {
    handlers.tool(value)
    return
  }
  if (kind === 'usage') {
    state.usageSeen = true
    if (typeof value.promptTokens === 'number') state.inputTokens = value.promptTokens
    if (typeof value.completionTokens === 'number') state.outputTokens = value.completionTokens
    return
  }
  if (kind === 'extendedUsage') {
    state.usageSeen = true
    if (typeof value.inputTokens === 'number') state.inputTokens = value.inputTokens
    if (typeof value.outputTokens === 'number') state.outputTokens = value.outputTokens
    // cache_read_tokens / cache_write_tokens are carried on the same frame;
    // dropping them here is what made every Sand-routed Fable turn bill as
    // 100% uncached input (usage_log.cache_read_tokens = 0).
    if (typeof value.cacheReadTokens === 'number') state.cacheReadTokens = value.cacheReadTokens
    if (typeof value.cacheWriteTokens === 'number') state.cacheWriteTokens = value.cacheWriteTokens
    return
  }
  if (kind === 'error') {
    state.failed = true
    handlers.error(errorMessage(value))
  }
}

export function formatPublicCode(upstreamLabel: string, code: string): string {
  return upstreamLabel === DEFAULT_UPSTREAM_LABEL ? code : code.replace(/^CURSOR_SAND_/, '')
}

export function formatPublicMessage(upstreamLabel: string, message: string | null): string {
  const raw = message ?? `${upstreamLabel} inference failed`
  const text = isNonRetryableUpstreamReason(raw)
    ? raw.slice(0, -CURSOR_SAND_NON_RETRYABLE_SUFFIX.length)
    : raw
  if (upstreamLabel === DEFAULT_UPSTREAM_LABEL) return text
  return text.split(DEFAULT_UPSTREAM_LABEL).join(upstreamLabel).replace(/\bCURSOR_SAND_/g, '')
}

export function markNonRetryableHeader(res: ServerResponse, reason: string | null): void {
  if (!isNonRetryableUpstreamReason(reason)) return
  if (!res.headersSent) res.setHeader('x-should-retry', 'false')
}

export function resolveStreamErrorType(
  reason: string | null,
): 'api_error' | 'invalid_request_error' {
  return isNonRetryableUpstreamReason(reason) ? 'invalid_request_error' : 'api_error'
}

export async function emitStreamFailureSse(
  res: ServerResponse,
  upstreamLabel: string,
  error: unknown,
): Promise<void> {
  if (res.destroyed || res.writableEnded) return
  const raw = error instanceof Error ? error.message : String(error)
  const boxFailure = isCursorSandBoxError(raw)
  const known = raw === CURSOR_SAND_UPSTREAM_STALLED || raw === CURSOR_SAND_UPSTREAM_TERMINATED
  const message = boxFailure
    ? `${raw}${CURSOR_SAND_NON_RETRYABLE_SUFFIX}`
    : known
      ? `${upstreamLabel} inference failed: ${formatPublicCode(upstreamLabel, raw)} (upstream produced no frames; try a smaller step)`
      : raw === 'CURSOR_SAND_DOWNSTREAM_CLOSED'
        ? null
        : `${upstreamLabel} inference failed`
  if (message === null) return
  try {
    await emitSse(res, 'error', {
      type: 'error',
      error: { type: boxFailure ? 'invalid_request_error' : 'api_error', message },
    })
  } catch {
    // downstream already gone; nothing to tell
  }
}
