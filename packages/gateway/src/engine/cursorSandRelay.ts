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
import { spawnSync } from 'node:child_process'
import { createHash, randomBytes, randomUUID, timingSafeEqual } from 'node:crypto'
import { once } from 'node:events'
import { existsSync } from 'node:fs'
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http'
import { dirname, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { Agent as UndiciAgent, type Dispatcher } from 'undici'
// protobufjs is CommonJS. Node's native ESM loader exposes it only through
// `default`; a namespace import works under the TS test loader but becomes
// `{ default: ... }` in the precompiled production gateway.
import protobuf from 'protobufjs'
import {
  CURSOR_SESSION_CLIENT_VERSION,
  CURSOR_SESSION_TOKEN_PATTERN,
  cursorModelById,
  cursorSessionChecksum,
  cursorSessionTokenExpiryMs,
  isCursorMachineId,
  parseTraceIdCandidate,
  TRACE_ID_HEADER,
} from '@openclaude/protocol'
import { createLogger } from '../logger.js'
import { classifyRunError } from '../errorClassify.js'
import {
  AUTHORITY_HEADER,
  LOCAL_CATALOG_HEADER,
  TURN_LEASE_HEADER,
  triggerLocalCatalogRefreshOnConfigChanged,
} from '../modelCatalogClient.js'

import { CursorSandBoxError, CursorSandBoxResolver, cursorSandBoxHeaders, cursorSandBoxTicketError, isCursorSandBoxError, type CursorSandBoxConnection, type CursorSandBoxPolicy } from './cursorSandBox.js'
import {
  CURSOR_SAND_NON_RETRYABLE_SUFFIX,
  CURSOR_SAND_PROMPT_TOO_LONG_PREFIX,
  CURSOR_SAND_UPSTREAM_STALLED,
  CURSOR_SAND_UPSTREAM_TERMINATED,
  TerminalSession,
  addRetryUsage,
  advertisedTools,
  classifyRelayTerminalCode,
  classifyUpstreamReadFailure,
  correctedToolBody,
  cursorSandPromptTooLongMessage,
  describeUpstreamError,
  errorMessage,
  isCursorSandOverflow,
  isNonRetryableUpstreamReason,
  looksLikeInvalidToolIntent,
  parseEndTrailer,
  recoverXmlToolCalls,
  safeRaw,
  stripNonRetryableMarker,
  usageBlock,
  usageSnapshot,
  type CursorSandServeResult,
  type CursorSandUsage,
  type TerminalEvidence,
  type ToolRecoveryDefinition,
  type UpstreamErrorInfo,
  type UsageEvidence,
} from './relayTerminalClassifier.js'

export {
  CURSOR_SAND_NON_RETRYABLE_SUFFIX,
  CURSOR_SAND_PROMPT_TOO_LONG_PREFIX,
  CURSOR_SAND_UPSTREAM_STALLED,
  CURSOR_SAND_UPSTREAM_TERMINATED,
  classifyRelayTerminalCode,
  classifyUpstreamReadFailure,
  cursorSandPromptTooLongMessage,
  describeUpstreamError,
  isCursorSandOverflow,
  isNonRetryableUpstreamReason,
  recoverXmlToolCalls,
  stripNonRetryableMarker,
  type CursorSandServeResult,
  type CursorSandUsage,
  type TerminalEvidence,
  type ToolRecoveryDefinition,
  type UpstreamErrorInfo,
  type UsageEvidence,
}

const log = createLogger({ module: 'cursorSandRelay' })
const DEFAULT_UPSTREAM = 'https://api2.cursor.sh'
/** Cursor 3.21.12 Sand desktop identity. Direct api2 Stream accepts Claude
 * families with this pair; Grok Bot 0.24.0/0.44.0 Box does not. */
export const CURSOR_SAND_DIRECT_CLIENT_VERSION = '3.21.12'
export const CURSOR_SAND_DIRECT_CLIENT_SOURCE = 'sand-desktop'
/**
 * Upstream body-read liveness. undici's global dispatcher defaults to
 * `bodyTimeout=300s`; a Sand inference that stays silent for five minutes
 * (large single-shot Write on a cold ~220k prompt) was torn down with a bare
 * `TypeError: terminated`, which CCB then re-ran as a non-streaming fallback,
 * hit the same wall again, and surfaced either an `upstream_failed` red card
 * or — worse — a "completed" turn whose tool call never happened. The relay
 * owns liveness now: no undici body timeout, one explicit stall budget, and a
 * named diagnostic so gateway/master can tell a stalled provider from a 5xx.
 */
// 8 min: comfortably above the 300s undici default that bit us (so legitimately
// slow ~220k-token prefills are not cut shorter than before) yet bounded, and
// tunable via OPENCLAUDE_CURSOR_SAND_STALL_MS. Note CCB's own 90s stream-idle
// watchdog never fires behind this relay because our 5s SSE pings reset it —
// this stall budget is the only liveness guard on the Sand path.
const DEFAULT_UPSTREAM_STALL_MS = 8 * 60_000
const UPSTREAM_HEADERS_TIMEOUT_MS = 10 * 60_000

function upstreamStallMs(): number {
  const raw = Number.parseInt(process.env.OPENCLAUDE_CURSOR_SAND_STALL_MS ?? '', 10)
  return Number.isFinite(raw) && raw >= 30_000 ? raw : DEFAULT_UPSTREAM_STALL_MS
}

let sandUpstreamDispatcher: Dispatcher | null = null
function upstreamDispatcher(): Dispatcher {
  if (!sandUpstreamDispatcher) {
    sandUpstreamDispatcher = new UndiciAgent({
      headersTimeout: UPSTREAM_HEADERS_TIMEOUT_MS,
      // Liveness is enforced by the relay's stall watchdog (see consumeFrames),
      // not by a fixed per-chunk deadline that ignores our own SSE pings.
      bodyTimeout: 0,
      keepAliveTimeout: 30_000,
    })
  }
  return sandUpstreamDispatcher
}
const DEFAULT_CLIENT_VERSION = 'cli-2026.12.10-878bda3'
const MAX_BODY_BYTES = 16 * 1024 * 1024
const PING_MS = 5_000

type JsonObject = Record<string, unknown>

interface AnthropicTool {
  name?: unknown
  description?: unknown
  input_schema?: unknown
}

interface AnthropicMessage {
  role?: unknown
  content?: unknown
}

interface AnthropicMessagesBody extends JsonObject {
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

interface RelayDeps {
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
   * Defaults to `'Cursor Sand'` for the in-container CCB path. The master's
   * external API-key proxy passes a neutral label so third-party clients
   * never learn which engine served them; internal `CURSOR_SAND_*` error
   * codes are stripped of their prefix in those messages for the same reason.
   */
  upstreamLabel?: string
}

/** Options for {@link CursorSandRelay.serveMessages}. */
export interface ServeMessagesOptions {
  /**
   * Model id to echo in the Anthropic response (`message_start.message.model`
   * / non-streaming `model`). Defaults to the upstream model id. The external
   * API-key proxy passes the public id the client asked for so the response
   * mirrors the request instead of leaking the internal engine id.
   */
  echoModel?: string
  /**
   * Optional per-call hook invoked at every terminal exit *before* writing a
   * success `message_stop` / assistant JSON or an error frame. Default web
   * callers omit it and keep the original exception/response semantics.
   */
  onTerminal?: (evidence: TerminalEvidence) => Promise<void>
  /**
   * Force the collect-then-emit streaming pipe. Production Sand routes use the
   * native tool protocol; tests covering the buffered pipe set this.
   */
  bufferedStreaming?: boolean
}

export const DEFAULT_UPSTREAM_LABEL = 'Cursor Sand'

export interface RelayPassthrough {
  baseUrl: string
  authToken: string
}

/** Per-turn model-authority headers CCB puts on every upstream request
 *  (`ANTHROPIC_CUSTOM_HEADERS`, see subprocessRunner `_buildAnthropicCustomHeadersEnv`).
 *  Passthrough must carry them to the internal proxy or the egress gate rejects. */
export const PASSTHROUGH_FORWARDED_HEADERS = [
  AUTHORITY_HEADER,
  TURN_LEASE_HEADER,
  LOCAL_CATALOG_HEADER,
] as const

export function defaultRelayPassthrough(env: NodeJS.ProcessEnv = process.env): RelayPassthrough | null {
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

interface RelayAuthCache {
  fingerprint: string
  accessToken: string
  expiresAt: number
}

interface ToolStreamState {
  index: number
  contentIndex: number | null
  id: string
  name: string
  args: string
  opened: boolean
  closed: boolean
}

interface StreamState {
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

function nextToolIndex(tools: ReadonlyMap<number, ToolStreamState>): number {
  let next = 0
  for (const index of tools.keys()) next = Math.max(next, index + 1)
  return next
}

function toolIndexForPart(
  tools: ReadonlyMap<number, ToolStreamState>,
  part: JsonObject,
): number {
  if (typeof part.toolIndex === 'number' && Number.isInteger(part.toolIndex) && part.toolIndex >= 0) {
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

function mergeToolPart(
  tools: Map<number, ToolStreamState>,
  part: JsonObject,
): ToolStreamState {
  const index = toolIndexForPart(tools, part)
  let tool = tools.get(index)
  if (!tool) {
    tool = {
      index,
      contentIndex: null,
      id: typeof part.toolCallId === 'string' && part.toolCallId
        ? part.toolCallId
        : `toolu_${randomBytes(12).toString('hex')}`,
      name: typeof part.toolName === 'string' ? part.toolName : '',
      args: '', opened: false, closed: false,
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
    resolve(moduleDir, 'cursorSandInference.proto'),
    resolve(moduleDir, '../../src/engine/cursorSandInference.proto'),
    resolve(process.cwd(), 'packages/gateway/src/engine/cursorSandInference.proto'),
  ]
  const hit = candidates.find((candidate) => existsSync(candidate))
  if (!hit) throw new Error('CURSOR_SAND_PROTOCOL_UNAVAILABLE')
  return hit
}

function getProtocolTypes(): { request: protobuf.Type; response: protobuf.Type } {
  if (protocolTypes) return protocolTypes
  const root = protobuf.loadSync(resolveProtocolPath())
  protocolTypes = {
    request: root.lookupType('aiserver.v1.InferenceStreamRequest'),
    response: root.lookupType('aiserver.v1.InferenceStreamResponse'),
  }
  return protocolTypes
}

function trimSecretBuffer(raw: Buffer): Buffer {
  let end = raw.length
  while (end > 0 && (raw[end - 1] === 0x0a || raw[end - 1] === 0x0d)) end--
  const out = Buffer.from(raw.subarray(0, end))
  raw.fill(0)
  if (out.length === 0 || out.includes(0x0a) || out.includes(0x0d)) {
    out.fill(0)
    throw new Error('CURSOR_SAND_CREDENTIAL_MALFORMED')
  }
  return out
}

export function readCursorApiKey(
  credentialName = 'api-key',
  poolGeneration?: string,
  keyFingerprint?: string,
): Buffer {
  if (!/^api-key(?:\.(?:[2-9]|[1-9][0-9]+))?$/.test(credentialName)) {
    throw new Error('CURSOR_SAND_CREDENTIAL_NAME_INVALID')
  }
  if (poolGeneration !== undefined && !/^gen-[0-9a-f]{24}$/.test(poolGeneration)) {
    throw new Error('CURSOR_SAND_POOL_GENERATION_INVALID')
  }
  if (keyFingerprint !== undefined && !/^[0-9a-f]{16}$/.test(keyFingerprint)) {
    throw new Error('CURSOR_SAND_KEY_FINGERPRINT_INVALID')
  }
  const credentialPath = poolGeneration
    ? `/run/oc/cursor-auth/.pool-generations/${poolGeneration}/${credentialName}`
    : `/run/oc/cursor-auth/${credentialName}`
  const result = spawnSync(
    '/usr/bin/sudo',
    ['-n', '/bin/cat', credentialPath],
    {
      encoding: null,
      maxBuffer: 4096,
      env: { PATH: '/usr/bin:/bin' },
      stdio: ['ignore', 'pipe', 'ignore'],
    },
  )
  if (result.status !== 0 || !Buffer.isBuffer(result.stdout)) {
    throw new Error('CURSOR_SAND_CREDENTIAL_UNAVAILABLE')
  }
  const key = trimSecretBuffer(Buffer.from(result.stdout))
  if (keyFingerprint) {
    const actual = createHash('sha256').update(key).update('\n').digest('hex').slice(0, 16)
    if (actual !== keyFingerprint) {
      key.fill(0)
      throw new Error('CURSOR_SAND_CREDENTIAL_FINGERPRINT_CHANGED')
    }
  }
  return key
}

export function readPrimaryCursorApiKey(): Buffer {
  return readCursorApiKey('api-key')
}

function decodeJwtExpiry(token: string, fallback: number): number {
  try {
    const part = token.split('.')[1]
    if (!part) return fallback
    const json = JSON.parse(Buffer.from(part, 'base64url').toString('utf8')) as { exp?: unknown }
    return typeof json.exp === 'number' && Number.isFinite(json.exp)
      ? json.exp * 1000
      : fallback
  } catch {
    return fallback
  }
}

function contentText(content: unknown): string {
  if (typeof content === 'string') return content
  if (!Array.isArray(content)) return ''
  return content
    .map((block) => {
      if (!block || typeof block !== 'object') return ''
      const record = block as JsonObject
      if ((record.type === 'text' || record.type === 'thinking') && typeof record.text === 'string') {
        return record.text
      }
      return ''
    })
    .filter(Boolean)
    .join('\n')
}

function contentParts(content: unknown): JsonObject[] {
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
      if (source.type === 'base64' && typeof source.data === 'string' && typeof source.media_type === 'string') {
        parts.push({ image: { data: source.data, mimeType: source.media_type } })
      }
      continue
    }
    if (block.type === 'document' && block.source && typeof block.source === 'object') {
      const source = block.source as JsonObject
      if (source.type === 'base64' && typeof source.data === 'string' && typeof source.media_type === 'string') {
        parts.push({ file: { data: source.data, mediaType: source.media_type, filename: String(block.title ?? 'document') } })
      }
    }
  }
  return parts
}

/**
 * Encode one Anthropic `tool_result` block as an InferenceToolResultPart.
 *
 * `result` (google.protobuf.Value) only carries text. Image/document blocks
 * returned by tools — the Read tool answers image files with an `image`
 * block — go to `experimental_content`, which is the InferenceContentPart
 * list the proto reserves for multimodal tool output. Without this the
 * relay used to squash a screenshot Read into an empty string and the
 * model reported the picture as "(omitted)".
 */
function toolResultPart(record: JsonObject, toolName: string): JsonObject {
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

function assistantHistoryText(content: unknown): string {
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
      chunks.push(`<tool_use name=${JSON.stringify(block.name)}>${JSON.stringify(block.input ?? {})}</tool_use>`)
    }
  }
  return chunks.join('\n')
}

function userHistoryText(content: unknown): string {
  if (typeof content === 'string') return content
  if (!Array.isArray(content)) return ''
  const chunks: string[] = []
  for (const raw of content) {
    if (!raw || typeof raw !== 'object') continue
    const block = raw as JsonObject
    if (block.type === 'text' && typeof block.text === 'string') chunks.push(block.text)
    if (block.type === 'tool_result' && typeof block.tool_use_id === 'string') {
      chunks.push(
        `<tool_result id=${JSON.stringify(block.tool_use_id)} error=${block.is_error === true ? 'true' : 'false'}>`
        + `${contentText(block.content)}</tool_result>`,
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
    return [{
      name: tool.name,
      description: typeof tool.description === 'string' ? tool.description : '',
      input_schema: tool.input_schema ?? { type: 'object', properties: {} },
    }]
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

function nativeInferenceTools(upstreamModel: string): boolean {
  // Every concrete Sand route uses InferenceService's native tool protocol.
  // The wire contract is intentionally guarded by the official Cursor 3.18
  // shape: InferenceAgentTool.parameters is a Struct containing a
  // `jsonSchema` member, not the JSON Schema document at the Struct root.
  return upstreamModel.length > 0
}

function inferenceTools(tools: unknown): JsonObject[] {
  if (!Array.isArray(tools)) return []
  return tools.flatMap((raw) => {
    if (!raw || typeof raw !== 'object') return []
    const tool = raw as AnthropicTool
    if (typeof tool.name !== 'string' || !tool.name) return []
    const schema = tool.input_schema && typeof tool.input_schema === 'object'
      ? tool.input_schema
      : { type: 'object', properties: {} }
    return [{
      name: tool.name,
      description: typeof tool.description === 'string' ? tool.description : '',
      parameters: {
        fields: {
          jsonSchema: protoValue(schema),
        },
      },
    }]
  })
}

function systemMessages(system: unknown, tools: unknown, nativeTools: boolean): JsonObject[] {
  const text = [contentText(system), nativeTools ? '' : toolProtocolPrompt(tools)].filter(Boolean).join('\n\n')
  return text ? [{ role: 4, text }] : []
}

function protoValue(value: unknown): JsonObject {
  if (value === null || value === undefined) return { nullValue: 0 }
  if (typeof value === 'string') return { stringValue: value }
  if (typeof value === 'number') return { numberValue: value }
  if (typeof value === 'boolean') return { boolValue: value }
  if (Array.isArray(value)) return { listValue: { values: value.map(protoValue) } }
  if (typeof value === 'object') {
    return {
      structValue: {
        fields: Object.fromEntries(Object.entries(value as JsonObject).map(([key, item]) => [key, protoValue(item)])),
      },
    }
  }
  return { stringValue: String(value) }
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
        if (record.type === 'tool_use' && typeof record.id === 'string' && typeof record.name === 'string') {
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
        const text = message.content.flatMap((block) => {
          if (!block || typeof block !== 'object') return []
          const record = block as JsonObject
          return record.type === 'text' && typeof record.text === 'string' ? [record.text] : []
        }).join('\n')
        const toolCalls = message.content.flatMap((block) => {
          if (!block || typeof block !== 'object') return []
          const record = block as JsonObject
          if (record.type !== 'tool_use' || typeof record.id !== 'string' || typeof record.name !== 'string') return []
          return [{
            toolCallId: record.id,
            toolName: record.name,
            rawToolCallArgs: JSON.stringify(record.input ?? {}),
          }]
        })
        if (text || toolCalls.length > 0) out.push({ role: 2, ...(text ? { text } : {}), ...(toolCalls.length ? { toolCalls } : {}) })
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
            toolContent: { parts: [toolResultPart(record, toolNames.get(record.tool_use_id) ?? '')] },
          })
          continue
        }
        userBlocks.push(record)
      }
      // Text, image and document blocks that ride alongside tool results
      // (or make up a plain user turn) keep their media: Anthropic image
      // blocks become InferenceImagePart so vision-capable Sand models see
      // the pixels instead of an empty text turn.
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
  const payload = request.encode(request.fromObject({
    messages,
    tools: useNativeTools ? inferenceTools(body.tools) : [],
    modelConfig: {
      maxTokens: typeof body.max_tokens === 'number' ? Math.max(1, Math.floor(body.max_tokens)) : 4096,
      ...(typeof body.temperature === 'number' ? { temperature: body.temperature } : {}),
      ...(typeof body.top_p === 'number' ? { topP: body.top_p } : {}),
      ...(Array.isArray(body.stop_sequences) ? { stopSequences: body.stop_sequences.filter((x): x is string => typeof x === 'string') } : {}),
    },
    modelId: model.upstreamModel,
    requestedModel,
    invocationId,
    conversationId: randomUUID(),
  })).finish()
  return { bytes: payload, upstreamModel: model.upstreamModel, invocationId }
}

function connectEnvelope(payload: Uint8Array): Buffer {
  const out = Buffer.allocUnsafe(5 + payload.byteLength)
  out[0] = 0
  out.writeUInt32BE(payload.byteLength, 1)
  Buffer.from(payload).copy(out, 5)
  return out
}

function sseChunk(event: string, data: unknown): string {
  return `event: ${event}\ndata: ${JSON.stringify(data)}\n\n`
}

async function emitSse(res: ServerResponse, event: string, data: unknown): Promise<void> {
  if (res.destroyed || res.writableEnded) throw new Error('CURSOR_SAND_DOWNSTREAM_CLOSED')
  if (!res.write(sseChunk(event, data))) await once(res, 'drain')
}

async function startBlock(res: ServerResponse, index: number, contentBlock: JsonObject): Promise<void> {
  await emitSse(res, 'content_block_start', { type: 'content_block_start', index, content_block: contentBlock })
}

async function stopBlock(res: ServerResponse, index: number): Promise<void> {
  await emitSse(res, 'content_block_stop', { type: 'content_block_stop', index })
}

function decodeFrame(bytes: Buffer): JsonObject {
  const { response } = getProtocolTypes()
  return response.toObject(response.decode(bytes), {
    defaults: false,
    longs: String,
    oneofs: true,
  }) as JsonObject
}

export class CursorSandRelay {
  private readonly deps: Required<Pick<RelayDeps, 'fetchImpl' | 'readApiKey' | 'upstreamBaseUrl' | 'clientVersion' | 'now' | 'upstreamStallMs'>>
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
  private readonly requestStats = { messages: 0, inferenceAttempts: 0, toolCorrections: 0, passthroughAttempts: 0 }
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
  getRequestStats(): Readonly<{ messages: number; inferenceAttempts: number; toolCorrections: number; passthroughAttempts: number }> {
    return { ...this.requestStats }
  }

  constructor(deps: RelayDeps = {}) {
    this.credentialKind = deps.credentialKind ?? 'api_key'
    this.upstreamLabel = deps.upstreamLabel?.trim() || DEFAULT_UPSTREAM_LABEL
    if (this.credentialKind === 'session') {
      // Fail closed at construction: a session slot without its persisted
      // machine id would either be rejected upstream or, worse, tempt a
      // per-request regeneration that trips Cursor's "Too many computers".
      if (!isCursorMachineId(deps.machineId)) throw new Error('CURSOR_SAND_SESSION_MACHINE_ID_INVALID')
      this.machineId = deps.machineId
    } else {
      this.machineId = null
    }
    this.deps = {
      fetchImpl: deps.fetchImpl ?? fetch,
      readApiKey: deps.readApiKey ?? (() => readCursorApiKey(
        deps.credentialName ?? 'api-key',
        deps.poolGeneration,
        deps.keyFingerprint,
      )),
      upstreamBaseUrl: (deps.upstreamBaseUrl ?? DEFAULT_UPSTREAM).replace(/\/+$/, ''),
      clientVersion: deps.clientVersion
        ?? (deps.directStream
          ? CURSOR_SAND_DIRECT_CLIENT_VERSION
          : this.credentialKind === 'session' ? CURSOR_SESSION_CLIENT_VERSION : DEFAULT_CLIENT_VERSION),
      now: deps.now ?? Date.now,
      upstreamStallMs: deps.upstreamStallMs ?? upstreamStallMs(),
    }
    this.directStream = deps.directStream === true
    if (deps.boxAccountId !== undefined) this.boxResolver = new CursorSandBoxResolver({
      accountId: deps.boxAccountId, credentialKind: this.credentialKind,
      fetchImpl: (url, init) => this.fetchUpstream(url, init), readPolicy: deps.readBoxPolicy, now: this.deps.now,
    })
    this.onRequestForTest = deps.onRequestForTest
    this.onRawTextForTest = deps.onRawTextForTest
    this.passthrough = deps.passthrough === undefined ? defaultRelayPassthrough() : deps.passthrough
  }

  /**
   * Forward a non-Sand model request to the gateway's internal Anthropic
   * proxy verbatim (streaming or not). CCB sub-agents inherit this relay as
   * ANTHROPIC_BASE_URL but are pinned to a catalog CCB model; without this
   * every Agent tool call under a Cursor session died with a 502 that hid
   * the real CURSOR_SAND_MODEL_NOT_SUPPORTED cause.
   */
  private async passthroughMessages(
    body: AnthropicMessagesBody,
    raw: Buffer,
    incoming: IncomingMessage['headers'],
    res: ServerResponse,
    signal: AbortSignal,
  ): Promise<void> {
    this.requestStats.passthroughAttempts++
    const target = this.passthrough
    if (!target) {
      res.statusCode = 400
      res.setHeader('content-type', 'application/json')
      res.end(JSON.stringify({
        type: 'error',
        error: { type: 'invalid_request_error', message: `model ${String(body.model)} is not a Cursor Sand route and no passthrough proxy is configured` },
      }))
      return
    }
    log.info('cursor sand relay passthrough', { model: String(body.model), stream: body.stream !== false, ...this.traceFields() })
    const headers: Record<string, string> = {
      'content-type': 'application/json',
      'anthropic-version': '2023-06-01',
      authorization: `Bearer ${target.authToken}`,
      'x-api-key': target.authToken,
      accept: body.stream === false ? 'application/json' : 'text/event-stream',
    }
    // CCB attaches the turn's model-authority envelopes via ANTHROPIC_CUSTOM_HEADERS;
    // the egress gate is fail-closed, so a passthrough that dropped them made every
    // sub-agent call 403 MODEL_AUTHORITY_INVALID ("request carries no model authority").
    for (const name of PASSTHROUGH_FORWARDED_HEADERS) {
      const value = incoming[name]
      const single = Array.isArray(value) ? value[0] : value
      if (typeof single === 'string' && single !== '' && !/[^\x21-\x7e]/.test(single)) {
        headers[name] = single
      }
    }
    // Egress binds it at step 0 and never forwards it upstream (OCV5-569); never taken from the caller.
    if (this.traceId) headers[TRACE_ID_HEADER] = this.traceId
    const upstream = await this.deps.fetchImpl(`${target.baseUrl}/v1/messages`, {
      method: 'POST',
      headers,
      body: new Uint8Array(raw),
      signal,
    })
    res.statusCode = upstream.status
    const contentType = upstream.headers.get('content-type')
    if (contentType) res.setHeader('content-type', contentType)
    res.setHeader('cache-control', 'no-cache')
    if (!upstream.body) {
      res.end()
      return
    }
    const reader = upstream.body.getReader()
    const inspect409 = upstream.status === 409
    const bodyChunks: Buffer[] = []
    let bodySnippetBytes = 0
    try {
      for (;;) {
        const { value, done } = await reader.read()
        if (done) break
        if (value && value.length > 0) {
          const buf = Buffer.from(value)
          if (inspect409 && bodySnippetBytes < 2048) {
            const slice = buf.subarray(0, 2048 - bodySnippetBytes)
            bodyChunks.push(slice)
            bodySnippetBytes += slice.length
          }
          res.write(buf)
        }
      }
      if (inspect409 && bodyChunks.length > 0) {
        const snippet = Buffer.concat(bodyChunks).toString('utf8')
        if (classifyRunError(snippet).code === 'model_config_changed_retry_turn') {
          triggerLocalCatalogRefreshOnConfigChanged('cursor_relay_passthrough_409')
        }
      }
    } finally {
      reader.releaseLock()
      res.end()
    }
  }

  async start(): Promise<string> {
    if (this.origin) return `${this.origin}/route/${this.routeToken}`
    const server = createServer((req, res) => {
      void this.handle(req, res).catch(async (error: unknown) => {
        const raw = error instanceof Error ? error.message : String(error)
        // Stall / socket-termination diagnostics are already normalised by
        // consumeFrames; anything else is a relay-internal fault. Both are
        // surfaced verbatim so CCB's result text (and thus the gateway error
        // classifier) sees a stable code instead of a generic sentence.
        const known = raw === CURSOR_SAND_UPSTREAM_STALLED || raw === CURSOR_SAND_UPSTREAM_TERMINATED
        const message = known
          ? `${this.upstreamLabel} inference failed: ${this.publicCode(raw)} (upstream produced no frames; try a smaller step)`
          : `${this.upstreamLabel} inference failed`
        log.warn('cursor sand relay request failed', { error: raw, code: known ? raw : 'relay_error', ...this.traceFields() })
        if (!res.headersSent) {
          // 504 names the failure class (gateway timeout) for logs/metrics;
          // CCB retries any 5xx the same way, so this does not change retry
          // policy, only observability.
          res.statusCode = known ? 504 : 502
          res.setHeader('content-type', 'application/json')
          // A stalled upstream is not a transient 5xx worth CCB's 10× withRetry
          // loop (each attempt would burn another full stall budget and a fresh
          // ~200k cache write). Fail the turn once; master-side automatic
          // recovery already owns the bounded retry policy.
          if (known) res.setHeader('x-should-retry', 'false')
          res.end(JSON.stringify({ type: 'error', error: { type: 'api_error', message } }))
        } else {
          if (!res.destroyed && !res.writableEnded) {
            await emitSse(res, 'error', { type: 'error', error: { type: 'api_error', message } })
            res.end()
          }
        }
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

  private routeMatches(pathname: string): boolean {
    const prefix = `/route/${this.routeToken}`
    if (!pathname.startsWith('/route/')) return false
    const got = pathname.slice('/route/'.length).split('/')[0] ?? ''
    const expected = this.routeToken
    const a = Buffer.from(got)
    const b = Buffer.from(expected)
    const tokenMatches = a.length === b.length && timingSafeEqual(a, b)
    return tokenMatches && (pathname === `${prefix}/v1/messages` || pathname === `${prefix}/v1/messages/count_tokens`)
  }

  private async readBody(req: IncomingMessage): Promise<Buffer> {
    const chunks: Buffer[] = []
    let total = 0
    for await (const chunk of req) {
      const bytes = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)
      total += bytes.length
      if (total > MAX_BODY_BYTES) throw new Error('CURSOR_SAND_BODY_TOO_LARGE')
      chunks.push(bytes)
    }
    return Buffer.concat(chunks, total)
  }

  private async handle(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const url = new URL(req.url ?? '/', 'http://127.0.0.1')
    if (req.method !== 'POST' || !this.routeMatches(url.pathname)) {
      res.statusCode = 404
      res.end('not found')
      return
    }
    const raw = await this.readBody(req)
    let body: AnthropicMessagesBody
    try {
      body = JSON.parse(raw.toString('utf8')) as AnthropicMessagesBody
    } catch {
      res.statusCode = 400
      res.setHeader('content-type', 'application/json')
      res.end(JSON.stringify({ type: 'error', error: { type: 'invalid_request_error', message: 'invalid JSON body' } }))
      return
    }
    if (url.pathname.endsWith('/count_tokens')) {
      const estimate = Math.max(1, Math.ceil(raw.length / 4))
      res.statusCode = 200
      res.setHeader('content-type', 'application/json')
      res.end(JSON.stringify({ input_tokens: estimate }))
      return
    }
    const controller = new AbortController()
    this.activeRequests.add(controller)
    const abort = (): void => controller.abort()
    req.once('aborted', abort)
    res.once('close', abort)
    try {
      if (!isSandRoutableModel(body.model)) {
        await this.passthroughMessages(body, raw, req.headers, res, controller.signal)
        return
      }
      await this.handleMessages(body, res, controller.signal)
    } finally {
      req.off('aborted', abort)
      res.off('close', abort)
      this.activeRequests.delete(controller)
    }
  }

  private async accessToken(signal?: AbortSignal): Promise<string> {
    const key = this.deps.readApiKey()
    try {
      const fingerprint = createHash('sha256').update(key).digest('hex')
      const now = this.deps.now()
      if (
        this.authCache
        && this.authCache.fingerprint === fingerprint
        && this.authCache.expiresAt > now + 60_000
      ) return this.authCache.accessToken
      if (this.credentialKind === 'session') {
        // The slot already holds the account session accessToken. There is
        // no exchange step; expiry is enforced here and fails loud instead
        // of silently degrading to another credential.
        const sessionToken = key.toString('utf8').trim()
        if (!CURSOR_SESSION_TOKEN_PATTERN.test(sessionToken)) throw new Error('CURSOR_SAND_SESSION_TOKEN_MALFORMED')
        const expiresAt = cursorSessionTokenExpiryMs(sessionToken)
        if (expiresAt === null) throw new Error('CURSOR_SAND_SESSION_TOKEN_MALFORMED')
        if (expiresAt <= now + 60_000) throw new Error('CURSOR_SAND_SESSION_EXPIRED')
        this.authCache = { fingerprint, accessToken: sessionToken, expiresAt }
        return sessionToken
      }
      const response = await this.deps.fetchImpl(`${this.deps.upstreamBaseUrl}/auth/exchange_user_api_key`, {
        method: 'POST',
        headers: {
          authorization: `Bearer ${key.toString('utf8')}`,
          'content-type': 'application/json',
        },
        body: '{}',
        signal,
      })
      if (!response.ok) throw new Error(`CURSOR_SAND_AUTH_HTTP_${response.status}`)
      const auth = await response.json() as JsonObject
      const accessToken = typeof auth.accessToken === 'string'
        ? auth.accessToken
        : typeof auth.access_token === 'string'
          ? auth.access_token
          : null
      if (!accessToken) throw new Error('CURSOR_SAND_AUTH_TOKEN_MISSING')
      this.authCache = {
        fingerprint,
        accessToken,
        expiresAt: decodeJwtExpiry(accessToken, now + 5 * 60_000),
      }
      return accessToken
    } finally {
      key.fill(0)
    }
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
      const busy = response.status === 429 && response.headers.get('x-oc-sand-box-upstream') !== '1'
      const unavailable = response.status === 404 || response.status >= 500 || !response.body
      if (rejected || busy || unavailable) {
        if (rejected) this.boxResolver!.invalidate(box)
        await response.body?.cancel().catch(() => {})
        throw new CursorSandBoxError(rejected ? 'CONNECTION_REJECTED' : busy ? 'BUSY' : response.status === 404 ? 'RELAY_NOT_READY' : 'UPSTREAM_FAILED')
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
      // Credential failures (expired/malformed session token, exchange
      // rejected) are operator problems, not transient inference faults:
      // surface the code so the turn error names the real cause.
      const message = error instanceof Error ? error.message : ''
      if (isCursorSandBoxError(message)) {
        await terminal.notifyCatch(this.initialState(), message)
        res.statusCode = 400
        res.setHeader('content-type', 'application/json')
        res.setHeader('x-should-retry', 'false')
        res.end(JSON.stringify({ type: 'error', error: {
          type: 'invalid_request_error', message: `${message}${CURSOR_SAND_NON_RETRYABLE_SUFFIX}`,
        } }))
        return { kind: 'rejected', status: 400, reason: message, written: true }
      }
      if (/^CURSOR_SAND_(?:SESSION|AUTH)_/.test(message)) {
        log.warn('cursor sand credential rejected', { code: message, credentialKind: this.credentialKind, ...this.traceFields() })
        await terminal.notifyCatch(this.initialState(), message)
        res.statusCode = 401
        res.setHeader('content-type', 'application/json')
        res.end(JSON.stringify({
          type: 'error',
          error: { type: 'authentication_error', message: `${this.upstreamLabel} credential rejected: ${this.publicCode(message)}` },
        }))
        return { kind: 'rejected', status: 401, reason: message, written: true }
      }
      await terminal.notifyCatch(this.initialState(), error)
      throw error
    }
    const upstream = opened.response
    if (!upstream.ok || !upstream.body) {
      // Context overflow must reach CCB as "Prompt is too long" (413 or an
      // overflow body) so reactive compaction fires instead of a dead api_error.
      const bodyText = await upstream.text().then((text) => text.slice(0, 2000), () => '')
      // The upstream HTTP status + body is the ground truth for a rejected open
      // (429 capacity, 5xx, auth). It was only echoed as `CURSOR_SAND_HTTP_<n>`
      // before, hiding the body; log it so operators see the real reason.
      log.warn('cursor sand upstream http error', {
        status: upstream.status,
        body: safeRaw(bodyText),
        upstreamModel: opened.upstreamModel,
        ...this.traceFields(),
      })
      const overflow = isCursorSandOverflow({ status: upstream.status, text: bodyText })
      const reason = overflow ? 'CURSOR_SAND_PROMPT_TOO_LONG' : `CURSOR_SAND_HTTP_${upstream.status}`
      await terminal.notifyCatch(this.initialState(), reason)
      res.statusCode = overflow ? 413 : (upstream.status || 502)
      res.setHeader('content-type', 'application/json')
      const message = overflow
        ? cursorSandPromptTooLongMessage(`${this.upstreamLabel} HTTP ${upstream.status}${bodyText ? ` ${bodyText}` : ''}`)
        : `${this.upstreamLabel} HTTP ${upstream.status}`
      res.end(JSON.stringify({
        type: 'error',
        error: { type: overflow ? 'invalid_request_error' : 'api_error', message },
      }))
      return {
        kind: 'rejected',
        status: res.statusCode,
        reason,
        written: true,
      }
    }
    // Anthropic's default is non-streaming; CCB's non-streaming fallback omits
    // `stream` entirely. Treating "absent" as streaming handed an SSE body to a
    // JSON-parsing SDK call, which surfaced as `Cannot read properties of
    // undefined (reading 'input_tokens')` inside CCB.
    const echoModel = options.echoModel ?? opened.upstreamModel
    if (body.stream !== true) {
      return this.pipeNonStreaming(upstream, opened.upstreamModel, echoModel, advertisedTools(body.tools), res, terminal)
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
   * Internal `CURSOR_SAND_*` codes are meaningful to operators reading the
   * container path; the external proxy's clients only get the suffix.
   */
  private publicCode(code: string): string {
    return this.upstreamLabel === DEFAULT_UPSTREAM_LABEL ? code : code.replace(/^CURSOR_SAND_/, '')
  }

  /** Stream `error` event text: parser-level defaults mention the default label; relabel for external clients.
   * The internal `[non-retryable]` marker never reaches the wire — it is turned into `x-should-retry: false`. */
  private publicMessage(message: string | null): string {
    const raw = message ?? `${this.upstreamLabel} inference failed`
    const text = isNonRetryableUpstreamReason(raw) ? raw.slice(0, -CURSOR_SAND_NON_RETRYABLE_SUFFIX.length) : raw
    if (this.upstreamLabel === DEFAULT_UPSTREAM_LABEL) return text
    return text.split(DEFAULT_UPSTREAM_LABEL).join(this.upstreamLabel).replace(/\bCURSOR_SAND_/g, '')
  }

  /**
   * Upstream said the fault is not retryable (provider 4xx such as the
   * 2026-09-08 `ERROR_PROVIDER_ERROR` / providerStatusCode 400). Tell the
   * client so before headers go out: Claude Code honours `x-should-retry:
   * false` and stops its 10× backoff loop (users otherwise sat through
   * "Retrying… attempt N/10" for minutes on a request that could never work).
   * Streaming responses already have headers on the wire; there the SSE
   * `error` text carries the reason and the client's own error type logic applies.
   */
  private markNonRetryable(res: ServerResponse, reason: string | null): void {
    if (!isNonRetryableUpstreamReason(reason)) return
    if (!res.headersSent) res.setHeader('x-should-retry', 'false')
  }

  /**
   * SSE `error` event type for a stream failure. On the native streaming
   * path `message_start` is already on the wire when the upstream trailer
   * arrives, so a header cannot carry the retry hint; the Anthropic error
   * *type* is the only signal left. `invalid_request_error` is the class the
   * client maps to a 400 and never retries, which is exactly what a provider
   * `isRetryable:false` fault deserves. Everything else stays `api_error`
   * (retryable 5xx semantics), preserving CCB's existing recovery loop.
   */
  private streamErrorType(reason: string | null): 'api_error' | 'invalid_request_error' {
    return isNonRetryableUpstreamReason(reason) ? 'invalid_request_error' : 'api_error'
  }

  /**
   * Server-side entry point: serve one Anthropic Messages request on `res`
   * without the loopback listener / route token. The master's external
   * API-key proxy uses this to run cursor-* models on behalf of a user and
   * settle credits from the returned usage. `start()` is not required —
   * inference only touches `deps`, the auth cache and the credential kind.
   *
   * `NOT_SAND_ROUTE` is returned **without writing** to `res` so the caller
   * decides how to answer (the container path forwards such requests via
   * `passthroughMessages`; the master path has no passthrough and 400s).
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

  private initialState(): StreamState {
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

  private applyFrame(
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
    const value = kind && frame[kind] && typeof frame[kind] === 'object'
      ? frame[kind] as JsonObject
      : {}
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

  private async consumeFrames(
    response: Response,
    onFrame: (frame: JsonObject) => void | Promise<void>,
    onEndError: (message: string) => void,
  ): Promise<void> {
    const reader = response.body!.getReader()
    let buffer = Buffer.alloc(0)
    const stallMs = this.deps.upstreamStallMs
    let stalled = false
    let stallTimer: NodeJS.Timeout | null = null
    const armStall = (): void => {
      if (stallTimer) clearTimeout(stallTimer)
      stallTimer = setTimeout(() => {
        stalled = true
        void reader.cancel(new Error(CURSOR_SAND_UPSTREAM_STALLED)).catch(() => {})
      }, stallMs)
      stallTimer.unref()
    }
    const startedAt = Date.now()
    let lastFrameAt = startedAt
    let frames = 0
    try {
      armStall()
      while (true) {
        let chunk: ReadableStreamReadResult<Uint8Array>
        try {
          chunk = await reader.read()
        } catch (error) {
          const code = classifyUpstreamReadFailure(error, stalled)
          log.warn('cursor sand upstream read failed', {
            code,
            frames,
            elapsedMs: Date.now() - startedAt,
            sinceLastFrameMs: Date.now() - lastFrameAt,
            raw: error instanceof Error ? error.message : String(error),
            ...this.traceFields(),
          })
          throw new Error(code)
        }
        const { done, value } = chunk
        if (done) {
          if (stalled) throw new Error(CURSOR_SAND_UPSTREAM_STALLED)
          break
        }
        armStall()
        lastFrameAt = Date.now()
        frames++
        buffer = Buffer.concat([buffer, Buffer.from(value)])
        while (buffer.length >= 5) {
          const flags = buffer[0]
          const length = buffer.readUInt32BE(1)
          if (buffer.length < 5 + length) break
          const payload = buffer.subarray(5, 5 + length)
          buffer = buffer.subarray(5 + length)
          if ((flags & 0x02) !== 0) {
            const error = parseEndTrailer(payload)
            if (error) {
              const box = this.boxResponses.get(response)
              const code = box ? (JSON.parse(payload.toString('utf8')) as { error?: { code?: unknown } }).error?.code : undefined
              const ticket = box ? cursorSandBoxTicketError(error, code) : null
              if (ticket && box) this.boxResolver?.invalidate(box)
              onEndError(ticket ?? error)
            }
          } else {
            const frame = decodeFrame(payload)
            const box = this.boxResponses.get(response)
            const ticket = box && frame.response === 'error' ? cursorSandBoxTicketError(errorMessage(frame.error), (frame.error as JsonObject | undefined)?.code ?? (frame.error as JsonObject | undefined)?.errorType) : null
            if (ticket && box) { this.boxResolver?.invalidate(box); onEndError(ticket) }
            else await onFrame(frame)
          }
        }
      }
      if (buffer.length !== 0) throw new Error('CURSOR_SAND_TRUNCATED_FRAME')
    } finally {
      if (stallTimer) clearTimeout(stallTimer)
      await reader.cancel().catch(() => {})
    }
  }

  /**
   * Surface an upstream/relay failure to CCB as an Anthropic SSE `error`
   * event while the response is still writable. Idempotent and never throws.
   */
  private async emitStreamFailure(res: ServerResponse, error: unknown): Promise<void> {
    if (res.destroyed || res.writableEnded) return
    const raw = error instanceof Error ? error.message : String(error)
    const boxFailure = isCursorSandBoxError(raw)
    const known = raw === CURSOR_SAND_UPSTREAM_STALLED || raw === CURSOR_SAND_UPSTREAM_TERMINATED
    const message = boxFailure ? `${raw}${CURSOR_SAND_NON_RETRYABLE_SUFFIX}` : known
      ? `${this.upstreamLabel} inference failed: ${this.publicCode(raw)} (upstream produced no frames; try a smaller step)`
      : raw === 'CURSOR_SAND_DOWNSTREAM_CLOSED'
        ? null
        : `${this.upstreamLabel} inference failed`
    if (message === null) return
    try {
      await emitSse(res, 'error', { type: 'error', error: { type: boxFailure ? 'invalid_request_error' : 'api_error', message } })
    } catch {
      // downstream already gone; nothing to tell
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
    const state = this.initialState()
    const messageId = `msg_${randomBytes(16).toString('hex')}`
    let streamError: string | null = null
    let pendingText = ''
    let textStreaming = false
    res.statusCode = 200
    res.setHeader('content-type', 'text/event-stream; charset=utf-8')
    res.setHeader('cache-control', 'no-cache, no-transform')
    res.setHeader('connection', 'keep-alive')
    const ping = setInterval(() => {
      if (!res.destroyed && !res.writableEnded && !res.writableNeedDrain) {
        res.write(sseChunk('ping', { type: 'ping' }))
      }
    }, PING_MS)
    ping.unref()

    const closeThinking = async (): Promise<void> => {
      if (state.thinkingIndex === null) return
      const index = state.thinkingIndex
      state.thinkingIndex = null
      await stopBlock(res, index)
    }
    const closeText = async (): Promise<void> => {
      if (state.textIndex === null) return
      const index = state.textIndex
      state.textIndex = null
      await stopBlock(res, index)
    }
    const shouldHoldText = (value: string): boolean => {
      const text = value.trimStart()
      if (!text) return true
      return text.startsWith('{')
        || text.startsWith('<tool')
        || /^tool[_ ]?call\s*:/i.test(text)
        || /^:\s*[A-Za-z][A-Za-z0-9_.-]*\s*(?:\n|$)/.test(text)
    }
    const emitText = async (value: string): Promise<void> => {
      if (!value) return
      await closeThinking()
      if (state.textIndex === null) {
        state.textIndex = state.nextIndex++
        await startBlock(res, state.textIndex, { type: 'text', text: '' })
      }
      await emitSse(res, 'content_block_delta', {
        type: 'content_block_delta',
        index: state.textIndex,
        delta: { type: 'text_delta', text: value },
      })
    }
    const openTool = async (tool: ToolStreamState): Promise<void> => {
      if (tool.opened || !tool.name) return
      await closeThinking()
      await closeText()
      tool.contentIndex = state.nextIndex++
      tool.opened = true
      await startBlock(res, tool.contentIndex, {
        type: 'tool_use', id: tool.id, name: tool.name, input: {},
      })
    }
    const finishTool = async (tool: ToolStreamState): Promise<void> => {
      await openTool(tool)
      if (tool.contentIndex === null) return
      await emitSse(res, 'content_block_delta', {
        type: 'content_block_delta',
        index: tool.contentIndex,
        delta: { type: 'input_json_delta', partial_json: tool.args || '{}' },
      })
      await stopBlock(res, tool.contentIndex)
      tool.contentIndex = null
      tool.closed = true
    }

    try {
      await emitSse(res, 'message_start', {
        type: 'message_start',
        message: {
          id: messageId,
          type: 'message',
          role: 'assistant',
          model: echoModel,
          content: [],
          stop_reason: null,
          stop_sequence: null,
          // Inference usage arrives after content; message_delta below carries
          // the authoritative totals.
          usage: { input_tokens: 0, output_tokens: 0 },
        },
      })
      await this.consumeFrames(
        upstream,
        async (frame) => {
          let text = ''
          let thinking = ''
          let signature = ''
          let toolPart: JsonObject | null = null
          this.applyFrame(state, frame, {
            text: (value) => { text = value },
            thinking: (value, valueSignature) => {
              thinking = value
              signature = valueSignature
            },
            tool: (part) => { toolPart = part },
            error: (message) => { streamError ??= message },
          })
          if (thinking || signature) {
            await closeText()
            if (state.thinkingIndex === null) {
              state.thinkingIndex = state.nextIndex++
              await startBlock(res, state.thinkingIndex, {
                type: 'thinking', thinking: '', signature: '',
              })
            }
            if (thinking) {
              await emitSse(res, 'content_block_delta', {
                type: 'content_block_delta',
                index: state.thinkingIndex,
                delta: { type: 'thinking_delta', thinking },
              })
            }
            if (signature) {
              await emitSse(res, 'content_block_delta', {
                type: 'content_block_delta',
                index: state.thinkingIndex,
                delta: { type: 'signature_delta', signature },
              })
            }
          }
          if (text) {
            if (textStreaming) {
              await emitText(text)
            } else {
              pendingText += text
              if (!shouldHoldText(pendingText)) {
                textStreaming = true
                await emitText(pendingText)
                pendingText = ''
              }
            }
          }
          const currentToolPart = toolPart as JsonObject | null
          if (currentToolPart) {
            const tool = mergeToolPart(state.tools, currentToolPart)
            await openTool(tool)
            if (currentToolPart.isComplete === true) await finishTool(tool)
          }
        },
        (message) => { streamError ??= message },
      )
      this.onRawTextForTest?.(state.text, 1)
      if (pendingText) {
        let recovered = recoverXmlToolCalls(pendingText, allowedTools)
        if (
          !state.failed
          && !streamError
          && allowedTools.length > 0
          && recovered.tools.length === 0
          && looksLikeInvalidToolIntent(pendingText, allowedTools)
        ) {
          const retry = await retryInvalidTool(pendingText)
          const retryState = this.initialState()
          let collected: Awaited<ReturnType<CursorSandRelay["collectInference"]>>
          try {
            collected = await this.collectInference(retry, retryState)
          } catch (err) {
            addRetryUsage(state, retryState)
            throw err
          }
          this.onRawTextForTest?.(collected.state.text, 2)
          addRetryUsage(state, collected.state)
          streamError ??= collected.streamError
          if (collected.state.thinking) {
            await closeText()
            if (state.thinkingIndex === null) {
              state.thinkingIndex = state.nextIndex++
              await startBlock(res, state.thinkingIndex, {
                type: 'thinking', thinking: '', signature: '',
              })
            }
            await emitSse(res, 'content_block_delta', {
              type: 'content_block_delta',
              index: state.thinkingIndex,
              delta: { type: 'thinking_delta', thinking: collected.state.thinking },
            })
            if (collected.thinkingSignature) {
              await emitSse(res, 'content_block_delta', {
                type: 'content_block_delta',
                index: state.thinkingIndex,
                delta: { type: 'signature_delta', signature: collected.thinkingSignature },
              })
            }
          }
          for (const retryTool of collected.state.tools.values()) {
            const index = nextToolIndex(state.tools)
            state.tools.set(index, {
              ...retryTool,
              index,
              contentIndex: null,
              opened: false,
              closed: false,
            })
          }
          recovered = recoverXmlToolCalls(collected.state.text, allowedTools)
          pendingText = recovered.text
          if (
            !collected.state.failed
            && !streamError
            && collected.state.tools.size === 0
            && recovered.tools.length === 0
            && looksLikeInvalidToolIntent(collected.state.text, allowedTools)
          ) {
            state.failed = true
            streamError = `${this.upstreamLabel} tool protocol remained invalid after one correction`
          }
        } else {
          pendingText = recovered.text
        }
        for (const recoveredTool of recovered.tools) {
          const index = nextToolIndex(state.tools)
          state.tools.set(index, {
            index,
            contentIndex: null,
            id: recoveredTool.id,
            name: recoveredTool.name,
            args: JSON.stringify(recoveredTool.input),
            opened: false,
            closed: false,
          })
          state.recoveredToolCount++
        }
        if (pendingText) {
          textStreaming = true
          await emitText(pendingText)
          pendingText = ''
        }
      }
      await closeThinking()
      await closeText()
      for (const tool of state.tools.values()) {
        if (!tool.closed || tool.contentIndex !== null) await finishTool(tool)
      }
      if (state.failed || streamError) {
        const reason = streamError ?? `${this.upstreamLabel} inference failed`
        await terminal.notify(state, 'failed', reason)
        await emitSse(res, 'error', {
          type: 'error',
          error: { type: this.streamErrorType(streamError), message: this.publicMessage(streamError) },
        })
        return { kind: 'failed', reason, usage: usageSnapshot(state) }
      }
      await terminal.notify(state, 'completed')
      const toolCount = [...state.tools.values()].filter((tool) => tool.name).length
      await emitSse(res, 'message_delta', {
        type: 'message_delta',
        delta: {
          stop_reason: toolCount > 0 ? 'tool_use' : 'end_turn',
          stop_sequence: null,
        },
        usage: usageBlock(state),
      })
      await emitSse(res, 'message_stop', { type: 'message_stop' })
      return { kind: 'completed', upstreamModel: model, usage: usageSnapshot(state) }
    } catch (error) {
      // Must run before the `finally` below ends the response: previously the
      // stream was closed cleanly here and the SSE `error` frame in start()'s
      // catch never went out, so CCB saw a truncated-but-"successful" message
      // (half-open tool_use → tool never executed → turn marked completed).
      await terminal.notifyCatch(state, error)
      await this.emitStreamFailure(res, error)
      throw error
    } finally {
      clearInterval(ping)
      if (!res.writableEnded) res.end()
    }
  }

  private async collectInference(upstream: Response, into: StreamState = this.initialState()): Promise<{
    state: StreamState
    thinkingSignature: string
    streamError: string | null
  }> {
    const state = into
    let thinkingSignature = ''
    let streamError: string | null = null
    await this.consumeFrames(
      upstream,
      (frame) => this.applyFrame(state, frame, {
        text: () => {},
        thinking: (_text, signature) => {
          if (signature) thinkingSignature = signature
        },
        tool: (part) => { mergeToolPart(state.tools, part) },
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

  private async pipeStreaming(
    upstream: Response,
    model: string,
    echoModel: string,
    allowedTools: readonly ToolRecoveryDefinition[],
    res: ServerResponse,
    retryInvalidTool: (invalidResponse: string) => Promise<Response>,
    terminal: TerminalSession,
  ): Promise<CursorSandServeResult> {
    let state = this.initialState()
    const messageId = `msg_${randomBytes(16).toString('hex')}`
    let streamError: string | null = null
    let thinkingSignature = ''
    res.statusCode = 200
    res.setHeader('content-type', 'text/event-stream; charset=utf-8')
    res.setHeader('cache-control', 'no-cache, no-transform')
    res.setHeader('connection', 'keep-alive')
    const ping = setInterval(() => {
      if (!res.destroyed && !res.writableEnded && !res.writableNeedDrain) {
        res.write(sseChunk('ping', { type: 'ping' }))
      }
    }, PING_MS)
    ping.unref()
    try {
      let collected = await this.collectInference(upstream, state)
      this.onRawTextForTest?.(collected.state.text, 1)
      state = collected.state
      streamError = collected.streamError
      thinkingSignature = collected.thinkingSignature
      let recovered = recoverXmlToolCalls(state.text, allowedTools)
      if (
        !state.failed
        && !streamError
        && allowedTools.length > 0
        && state.tools.size === 0
        && recovered.tools.length === 0
        && looksLikeInvalidToolIntent(state.text, allowedTools)
      ) {
        const firstInput = state.inputTokens
        const firstOutput = state.outputTokens
        const firstCacheRead = state.cacheReadTokens
        const firstCacheWrite = state.cacheWriteTokens
        const firstUsageSeen = state.usageSeen
        const retry = await retryInvalidTool(state.text)
        const retryState = this.initialState()
        try {
          collected = await this.collectInference(retry, retryState)
        } catch (err) {
          addRetryUsage(state, retryState)
          throw err
        }
        this.onRawTextForTest?.(collected.state.text, 2)
        state = collected.state
        state.inputTokens += firstInput
        state.outputTokens += firstOutput
        state.cacheReadTokens += firstCacheRead
        state.cacheWriteTokens += firstCacheWrite
        state.usageSeen = state.usageSeen || firstUsageSeen
        streamError = collected.streamError
        thinkingSignature = collected.thinkingSignature
        recovered = recoverXmlToolCalls(state.text, allowedTools)
        if (
          !state.failed
          && !streamError
          && state.tools.size === 0
          && recovered.tools.length === 0
          && looksLikeInvalidToolIntent(state.text, allowedTools)
        ) {
          state.failed = true
          streamError = `${this.upstreamLabel} tool protocol remained invalid after one correction`
        }
      }
      if (state.failed || streamError) {
        // Nothing has been written yet on this path (collectInference buffers
        // the whole upstream stream first), so the retry hint can still ride
        // as a header alongside the SSE error body.
        this.markNonRetryable(res, streamError)
        const reason = streamError ?? `${this.upstreamLabel} inference failed`
        await terminal.notify(state, 'failed', reason)
        await emitSse(res, 'error', {
          type: 'error',
          error: { type: this.streamErrorType(streamError), message: this.publicMessage(streamError) },
        })
        return { kind: 'failed', reason, usage: usageSnapshot(state) }
      }

      await emitSse(res, 'message_start', {
        type: 'message_start',
        message: {
          id: messageId,
          type: 'message',
          role: 'assistant',
          model: echoModel,
          content: [],
          stop_reason: null,
          stop_sequence: null,
          usage: usageBlock(state, { output_tokens: 0 }),
        },
      })

      if (state.thinking) {
        const index = state.nextIndex++
        await startBlock(res, index, { type: 'thinking', thinking: '', signature: '' })
        await emitSse(res, 'content_block_delta', {
          type: 'content_block_delta',
          index,
          delta: { type: 'thinking_delta', thinking: state.thinking },
        })
        if (thinkingSignature) {
          await emitSse(res, 'content_block_delta', {
            type: 'content_block_delta',
            index,
            delta: { type: 'signature_delta', signature: thinkingSignature },
          })
        }
        await stopBlock(res, index)
      }

      const visibleText = allowedTools.length > 0 ? recovered.text : state.text
      if (visibleText) {
        const index = state.nextIndex++
        await startBlock(res, index, { type: 'text', text: '' })
        await emitSse(res, 'content_block_delta', {
          type: 'content_block_delta',
          index,
          delta: { type: 'text_delta', text: visibleText },
        })
        await stopBlock(res, index)
      }

      for (const tool of state.tools.values()) {
        const index = state.nextIndex++
        await startBlock(res, index, { type: 'tool_use', id: tool.id, name: tool.name, input: {} })
        await emitSse(res, 'content_block_delta', {
          type: 'content_block_delta',
          index,
          delta: { type: 'input_json_delta', partial_json: tool.args || '{}' },
        })
        await stopBlock(res, index)
      }
      for (const tool of recovered.tools) {
        const index = state.nextIndex++
        await startBlock(res, index, { type: 'tool_use', id: tool.id, name: tool.name, input: {} })
        await emitSse(res, 'content_block_delta', {
          type: 'content_block_delta',
          index,
          delta: { type: 'input_json_delta', partial_json: JSON.stringify(tool.input) },
        })
        await stopBlock(res, index)
        state.recoveredToolCount++
      }

      await terminal.notify(state, 'completed')
      await emitSse(res, 'message_delta', {
        type: 'message_delta',
        delta: {
          stop_reason: state.tools.size + state.recoveredToolCount > 0 ? 'tool_use' : 'end_turn',
          stop_sequence: null,
        },
        usage: usageBlock(state),
      })
      await emitSse(res, 'message_stop', { type: 'message_stop' })
      return { kind: 'completed', upstreamModel: model, usage: usageSnapshot(state) }
    } catch (error) {
      // Must run before the `finally` below ends the response: previously the
      // stream was closed cleanly here and the SSE `error` frame in start()'s
      // catch never went out, so CCB saw a truncated-but-"successful" message
      // (half-open tool_use → tool never executed → turn marked completed).
      await terminal.notifyCatch(state, error)
      await this.emitStreamFailure(res, error)
      throw error
    } finally {
      clearInterval(ping)
      if (!res.writableEnded) res.end()
    }
  }

  private async pipeNonStreaming(
    upstream: Response,
    model: string,
    echoModel: string,
    allowedTools: readonly ToolRecoveryDefinition[],
    res: ServerResponse,
    terminal: TerminalSession,
  ): Promise<CursorSandServeResult> {
    const state = this.initialState()
    const tools = new Map<number, ToolStreamState>()
    let error: string | null = null
    try {
      await this.consumeFrames(
        upstream,
        (frame) => this.applyFrame(state, frame, {
          text: () => {},
          thinking: () => {},
          tool: (part) => { mergeToolPart(tools, part) },
          error: (message) => { error = message },
        }),
        (message) => { error = message },
      )
      if (error) {
        await terminal.notify(state, 'failed', error)
        res.statusCode = isCursorSandBoxError(error) ? 400 : 502
        res.setHeader('content-type', 'application/json')
        this.markNonRetryable(res, error)
        res.end(JSON.stringify({ type: 'error', error: { type: this.streamErrorType(error), message: this.publicMessage(error) } }))
        return { kind: 'rejected', status: res.statusCode, reason: error, written: true }
      }
      await terminal.notify(state, 'completed')
      const content: JsonObject[] = []
      const recovered = recoverXmlToolCalls(state.text, allowedTools)
      if (state.thinking) content.push({ type: 'thinking', thinking: state.thinking, signature: '' })
      if (recovered.text) content.push({ type: 'text', text: recovered.text })
      for (const tool of [...tools.values()].sort((a, b) => a.index - b.index)) {
        let input: unknown = {}
        try { input = tool.args ? JSON.parse(tool.args) : {} } catch { input = {} }
        content.push({ type: 'tool_use', id: tool.id, name: tool.name, input })
      }
      for (const tool of recovered.tools) {
        content.push({ type: 'tool_use', id: tool.id, name: tool.name, input: tool.input })
      }
      res.statusCode = 200
      res.setHeader('content-type', 'application/json')
      res.end(JSON.stringify({
        id: `msg_${randomBytes(16).toString('hex')}`,
        type: 'message', role: 'assistant', model: echoModel,
        content,
        stop_reason: tools.size + recovered.tools.length > 0 ? 'tool_use' : 'end_turn',
        stop_sequence: null,
        usage: usageBlock(state),
      }))
      return { kind: 'completed', upstreamModel: model, usage: usageSnapshot(state) }
    } catch (err) {
      await terminal.notifyCatch(state, err)
      throw err
    }
  }
}
