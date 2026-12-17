/**
 * Cursor Sand Relay Terminal Classification, Overflow/Upstream Error Normalization,
 * and Structured Tool-Call Recovery (OCV5-1185 P2-1C).
 *
 * Extracted from `cursorSandRelay.ts` into a pure L2 `gateway-engines` module with
 * zero `process.env`, zero `syncIo`, zero `emptyCatch`, and zero `typeEscape`.
 */
import { randomBytes } from 'node:crypto'
import Ajv2020 from 'ajv/dist/2020.js'
import { createLogger } from '../logger.js'
import {
  classifyEngineError,
  type EngineTerminalErrorClass,
  type OcpEngineErrorClassification,
  type OcpErrorAction,
} from './ocpErrorClassifier.js'

export type { EngineTerminalErrorClass, OcpEngineErrorClassification, OcpErrorAction }

const log = createLogger({ module: 'cursorSandRelay' })
const toolSchemaValidator = new Ajv2020({ strict: false, allErrors: false, validateFormats: false })

export type RelayJsonObject = Record<string, unknown>

export interface RelayAnthropicMessagesBody extends RelayJsonObject {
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

export interface CursorSandUsage {
  input_tokens: number
  output_tokens: number
  cache_read_input_tokens: number
  cache_creation_input_tokens: number
}

export interface UsageAccountingState {
  inputTokens: number
  outputTokens: number
  cacheReadTokens: number
  cacheWriteTokens: number
  usageSeen: boolean
}

export type UsageEvidence =
  | { kind: 'unobserved' }
  | { kind: 'reported'; usage: CursorSandUsage }

export type TerminalEvidence = {
  evidence: UsageEvidence
  outcome: 'completed' | 'failed'
  /** Normalised error classification only — no prompt, frames, tools, or credentials. */
  terminalCode?: string
  /** OCP-03 deterministic 4-class terminal classification (`PERMANENT | RETRYABLE | REAUTH | RESYNC`). */
  ocpErrorClass?: EngineTerminalErrorClass
  ocpReasonCode?: string
  ocpRecommendedAction?: OcpErrorAction
}

export type CursorSandServeResult =
  | { kind: 'completed'; upstreamModel: string; usage: CursorSandUsage }
  | { kind: 'rejected'; status: number; reason: string; written: boolean }
  | { kind: 'failed'; reason: string; usage: CursorSandUsage }

export const CURSOR_SAND_UPSTREAM_STALLED = 'CURSOR_SAND_UPSTREAM_STALLED'
export const CURSOR_SAND_UPSTREAM_TERMINATED = 'CURSOR_SAND_UPSTREAM_TERMINATED'
export const CURSOR_SAND_PROMPT_TOO_LONG_PREFIX = 'Prompt is too long'
export const CURSOR_SAND_NON_RETRYABLE_SUFFIX = ' [non-retryable]'

const SAND_ERROR_TYPE_INPUT_TOKEN_LIMIT = 2
const SAND_OVERFLOW_TEXT =
  /input[_ ]token[_ ]limit|prompt is too long|prompt[_ ]too[_ ]long|context[_ ](?:length|window)[_ ]?(?:exceeded|too long|limit)|too many input tokens|exceeds? (?:the )?(?:model(?:'s)? )?(?:maximum )?context|request entity too large|payload too large/i
const UPSTREAM_ERROR_FALLBACK_FRAME = 'Cursor Sand inference failed'
const UPSTREAM_ERROR_FALLBACK_TRAILER = 'Cursor Sand transport error'

const PERSISTED_RELAY_TERMINAL_CODES = new Set([
  'USER_CANCELLED',
  'CURSOR_SAND_ABORTED',
  'CURSOR_SAND_DOWNSTREAM_CLOSED',
  'CURSOR_SAND_UPSTREAM_ERROR',
  'CURSOR_SAND_UPSTREAM_TERMINATED',
  'CURSOR_SAND_UPSTREAM_STALLED',
  'CURSOR_SAND_TRUNCATED_FRAME',
  'CURSOR_SAND_PROMPT_TOO_LONG',
  'CURSOR_SAND_HTTP_ERROR',
  'CURSOR_SAND_AUTH_HTTP_ERROR',
  'CURSOR_SAND_RETRY_HTTP_ERROR',
])

export function usageBlock(
  state: Pick<
    UsageAccountingState,
    'inputTokens' | 'outputTokens' | 'cacheReadTokens' | 'cacheWriteTokens'
  >,
  overrides: { output_tokens?: number } = {},
): Record<string, number> {
  const cached = state.cacheReadTokens + state.cacheWriteTokens
  const uncachedInput =
    cached > 0 ? Math.max(0, state.inputTokens - cached) : state.inputTokens
  const usage: Record<string, number> = {
    input_tokens: uncachedInput,
    output_tokens: overrides.output_tokens ?? state.outputTokens,
  }
  if (state.cacheReadTokens > 0) usage.cache_read_input_tokens = state.cacheReadTokens
  if (state.cacheWriteTokens > 0) usage.cache_creation_input_tokens = state.cacheWriteTokens
  return usage
}

export function usageSnapshot(
  state: Pick<
    UsageAccountingState,
    'inputTokens' | 'outputTokens' | 'cacheReadTokens' | 'cacheWriteTokens'
  >,
): CursorSandUsage {
  const block = usageBlock(state)
  return {
    input_tokens: block.input_tokens ?? 0,
    output_tokens: block.output_tokens ?? 0,
    cache_read_input_tokens: block.cache_read_input_tokens ?? 0,
    cache_creation_input_tokens: block.cache_creation_input_tokens ?? 0,
  }
}

export function addRetryUsage(dst: UsageAccountingState, src: UsageAccountingState): void {
  dst.inputTokens += src.inputTokens
  dst.outputTokens += src.outputTokens
  dst.cacheReadTokens += src.cacheReadTokens
  dst.cacheWriteTokens += src.cacheWriteTokens
  dst.usageSeen = dst.usageSeen || src.usageSeen
}

export function classifyUpstreamReadFailure(error: unknown, stalled: boolean): string {
  if (stalled) return CURSOR_SAND_UPSTREAM_STALLED
  const message = error instanceof Error ? error.message : String(error)
  if (
    /\bterminated\b|ECONNRESET|socket hang up|other side closed|UND_ERR_(?:BODY_TIMEOUT|SOCKET|ABORTED)/i.test(
      message,
    )
  ) {
    return CURSOR_SAND_UPSTREAM_TERMINATED
  }
  return message || UPSTREAM_ERROR_FALLBACK_FRAME
}

export function isCursorSandOverflow(input: {
  status?: number
  code?: unknown
  errorType?: unknown
  text?: unknown
}): boolean {
  if (input.status === 413) return true
  if (input.errorType === SAND_ERROR_TYPE_INPUT_TOKEN_LIMIT) return true
  if (typeof input.code === 'string' && SAND_OVERFLOW_TEXT.test(input.code)) return true
  return typeof input.text === 'string' && SAND_OVERFLOW_TEXT.test(input.text)
}

export function cursorSandPromptTooLongMessage(detail: string): string {
  const trimmed = detail.trim()
  if (!trimmed) return CURSOR_SAND_PROMPT_TOO_LONG_PREFIX
  if (trimmed.toLowerCase().startsWith(CURSOR_SAND_PROMPT_TOO_LONG_PREFIX.toLowerCase())) {
    return trimmed
  }
  return `${CURSOR_SAND_PROMPT_TOO_LONG_PREFIX}: ${trimmed}`
}

export interface UpstreamErrorInfo {
  message: string
  code: string | null
  debugError: string | null
  providerStatusCode: string | null
  retryable: boolean | null
}

function isPlainObj(v: unknown): v is RelayJsonObject {
  return typeof v === 'object' && v !== null && !Array.isArray(v)
}

interface ExtractedDebugDetail {
  debugError: string | null
  title: string
  detail: string
  providerStatusCode: string | null
  retryable: boolean | null
}

function extractFirstDebugDetail(details: unknown): ExtractedDebugDetail {
  const res: ExtractedDebugDetail = {
    debugError: null,
    title: '',
    detail: '',
    providerStatusCode: null,
    retryable: null,
  }
  if (!Array.isArray(details)) return res
  for (const entry of details) {
    if (!isPlainObj(entry) || !isPlainObj(entry.debug)) continue
    const dbg = entry.debug
    if (typeof dbg.error === 'string' && dbg.error) res.debugError = dbg.error
    if (isPlainObj(dbg.details)) {
      const inner = dbg.details
      if (typeof inner.title === 'string') res.title = inner.title.trim()
      if (typeof inner.detail === 'string') res.detail = inner.detail.trim()
      if (typeof inner.isRetryable === 'boolean') res.retryable = inner.isRetryable
      if (isPlainObj(inner.additionalInfo)) {
        const st = inner.additionalInfo.providerStatusCode
        if (typeof st === 'string' && st) res.providerStatusCode = st
        else if (typeof st === 'number') res.providerStatusCode = String(st)
      }
    }
    if (res.debugError || res.title || res.detail) break
  }
  return res
}

export function describeUpstreamError(
  record: RelayJsonObject,
  fallback: string,
  options: { codePrefix?: boolean } = {},
): UpstreamErrorInfo {
  const codePrefix = options.codePrefix ?? true
  const code = typeof record.code === 'string' && record.code ? record.code : null
  const topMessage =
    typeof record.message === 'string' && record.message.trim() ? record.message.trim() : ''
  const extracted = extractFirstDebugDetail(record.details)
  const generic = !topMessage || /^error$/i.test(topMessage)
  let message: string
  if (extracted.title || extracted.detail) {
    const head = extracted.title || extracted.debugError || code || fallback
    const withStatus = extracted.providerStatusCode
      ? `${head} (${extracted.providerStatusCode})`
      : head
    message = extracted.detail ? `${withStatus}: ${extracted.detail}` : withStatus
  } else if (!generic) {
    const errTypePrefix =
      typeof record.errorType === 'number' && record.errorType > 0
        ? `error_type_${record.errorType}`
        : ''
    const prefix = codePrefix ? (code ?? errTypePrefix) : ''
    message = prefix ? `${prefix}: ${topMessage}` : topMessage
  } else {
    const head = extracted.debugError ?? code ?? fallback
    message = extracted.providerStatusCode ? `${head} (${extracted.providerStatusCode})` : head
  }
  return {
    message,
    code,
    debugError: extracted.debugError,
    providerStatusCode: extracted.providerStatusCode,
    retryable: extracted.retryable,
  }
}

export function isNonRetryableUpstreamReason(reason: string | null | undefined): boolean {
  return typeof reason === 'string' && reason.endsWith(CURSOR_SAND_NON_RETRYABLE_SUFFIX)
}

export function stripNonRetryableMarker(reason: string): string {
  return isNonRetryableUpstreamReason(reason)
    ? reason.slice(0, -CURSOR_SAND_NON_RETRYABLE_SUFFIX.length)
    : reason
}

export function safeRaw(value: unknown): string {
  try {
    const text = typeof value === 'string' ? value : JSON.stringify(value)
    return text.length > 1500 ? `${text.slice(0, 1500)}…` : text
  } catch {
    return String(value)
  }
}

export function errorMessage(value: unknown): string {
  if (isPlainObj(value)) {
    log.warn('cursor sand error frame', { raw: safeRaw(value) })
    const info = describeUpstreamError(value, UPSTREAM_ERROR_FALLBACK_FRAME)
    const composed =
      info.retryable === false ? `${info.message}${CURSOR_SAND_NON_RETRYABLE_SUFFIX}` : info.message
    return isCursorSandOverflow({
      code: value.code,
      errorType: value.errorType,
      text: info.message,
    })
      ? cursorSandPromptTooLongMessage(composed)
      : composed
  }
  return UPSTREAM_ERROR_FALLBACK_FRAME
}

export function parseEndTrailer(bytes: Buffer): string | null {
  if (bytes.length === 0) return null
  try {
    const parsed: unknown = JSON.parse(bytes.toString('utf8'))
    if (!isPlainObj(parsed) || !isPlainObj(parsed.error)) return null
    const record = parsed.error
    log.warn('cursor sand end trailer error', { raw: safeRaw(record) })
    const info = describeUpstreamError(record, UPSTREAM_ERROR_FALLBACK_TRAILER, {
      codePrefix: false,
    })
    const composed =
      info.retryable === false ? `${info.message}${CURSOR_SAND_NON_RETRYABLE_SUFFIX}` : info.message
    return isCursorSandOverflow({ code: record.code, text: info.message })
      ? cursorSandPromptTooLongMessage(composed)
      : composed
  } catch {
    return 'Cursor Sand transport trailer was malformed'
  }
}

export function classifyRelayTerminalCode(error: unknown): string {
  if (error == null) return 'CURSOR_SAND_UPSTREAM_ERROR'
  const errObj = typeof error === 'object' ? (error as { name?: unknown; message?: unknown }) : null
  const msg =
    typeof error === 'string'
      ? error
      : typeof errObj?.message === 'string'
        ? errObj.message
        : String(error)
  if (msg === 'USER_CANCELLED') return 'USER_CANCELLED'
  const token = msg.trim().split(/[\s:]/, 1)[0] ?? ''
  if (token !== 'USER_CANCELLED' && PERSISTED_RELAY_TERMINAL_CODES.has(token)) return token
  if (/^CURSOR_SAND_(AUTH_|RETRY_)?HTTP_[1-5][0-9]{2}$/.test(token)) return token
  const errName = typeof errObj?.name === 'string' ? errObj.name : ''
  if (errName === 'AbortError' || msg === 'AbortError') return 'CURSOR_SAND_ABORTED'
  if (errName === 'TypeError' || /terminated|ECONNRESET|EPIPE|UND_ERR|fetch failed/i.test(msg)) {
    return 'CURSOR_SAND_UPSTREAM_TERMINATED'
  }
  return 'CURSOR_SAND_UPSTREAM_ERROR'
}

/**
 * OCP-03 deterministic 4-class error classifier for Claude / Cursor Sand relay failures.
 * Maps normalized relay codes and raw errors into `PERMANENT | RETRYABLE | REAUTH | RESYNC`
 * without altering legacy `classifyRelayTerminalCode` contracts.
 */
export function classifyRelayOcpError(
  error: unknown,
  opts?: { readonly terminalCode?: string; readonly statusCode?: number | null },
): OcpEngineErrorClassification {
  const code = opts?.terminalCode ?? classifyRelayTerminalCode(error)
  const msg =
    typeof error === 'string'
      ? error
      : error instanceof Error
        ? error.message
        : error != null
          ? String(error)
          : ''
  const cause = error instanceof Error ? (error as Error & { cause?: unknown }).cause : undefined
  if (code === 'USER_CANCELLED' || code === 'CURSOR_SAND_ABORTED') {
    return classifyEngineError({ code: 'USER_CANCELLED', message: msg || code, engine: 'cursor-sand-relay', cause })
  }
  if (code === 'CURSOR_SAND_PROMPT_TOO_LONG') {
    return classifyEngineError({ code: 'PROMPT_TOO_LONG', message: msg || code, engine: 'cursor-sand-relay', cause })
  }
  if (code === 'CURSOR_SAND_AUTH_HTTP_ERROR' || code.startsWith('CURSOR_SAND_AUTH_HTTP_')) {
    const authHttp = /^CURSOR_SAND_AUTH_HTTP_(\d{3})$/.exec(code)?.[1]
    return classifyEngineError({
      code: 'AUTH_ERROR',
      statusCode: opts?.statusCode ?? (authHttp ? Number(authHttp) : 401),
      message: msg || code,
      engine: 'cursor-sand-relay',
      cause,
    })
  }
  if (code === 'CURSOR_SAND_UPSTREAM_STALLED') {
    return classifyEngineError({ code: 'UPSTREAM_TIMEOUT', message: msg || code, engine: 'cursor-sand-relay', cause })
  }
  if (code === 'CURSOR_SAND_UPSTREAM_TERMINATED' || code === 'CURSOR_SAND_TRUNCATED_FRAME') {
    return classifyEngineError({ code: 'NETWORK_ERROR', message: msg || code, engine: 'cursor-sand-relay', cause })
  }
  if (code === 'CURSOR_SAND_RETRY_HTTP_ERROR' || code.startsWith('CURSOR_SAND_RETRY_HTTP_')) {
    const retryHttp = /^CURSOR_SAND_RETRY_HTTP_(\d{3})$/.exec(code)?.[1]
    return classifyEngineError({
      code: 'UPSTREAM_FAILED',
      statusCode: opts?.statusCode ?? (retryHttp ? Number(retryHttp) : 503),
      message: msg || code,
      engine: 'cursor-sand-relay',
      cause,
    })
  }
  const httpMatch = /^CURSOR_SAND_HTTP_(\d{3})$/.exec(code)?.[1]
  return classifyEngineError({
    message: msg || code,
    code: code === 'CURSOR_SAND_UPSTREAM_ERROR' ? undefined : code,
    statusCode: opts?.statusCode ?? (httpMatch ? Number(httpMatch) : null),
    engine: 'cursor-sand-relay',
    cause,
  })
}

export class TerminalSession {
  notified = false
  hookFailed = false
  hookError: unknown = null

  constructor(private readonly onTerminal?: (ev: TerminalEvidence) => Promise<void>) {}

  evidence(state: UsageAccountingState): UsageEvidence {
    return state.usageSeen ? { kind: 'reported', usage: usageSnapshot(state) } : { kind: 'unobserved' }
  }

  async notify(
    state: UsageAccountingState,
    outcome: 'completed' | 'failed',
    terminalCode?: string,
    rawError?: unknown,
  ): Promise<void> {
    if (this.notified) return
    this.notified = true
    if (!this.onTerminal) return
    const normalizedCode = terminalCode ? classifyRelayTerminalCode(terminalCode) : undefined
    const ocp =
      outcome === 'failed'
        ? classifyRelayOcpError(rawError ?? terminalCode, normalizedCode ? { terminalCode: normalizedCode } : undefined)
        : null
    try {
      await this.onTerminal({
        evidence: this.evidence(state),
        outcome,
        ...(normalizedCode ? { terminalCode: normalizedCode } : {}),
        ...(ocp
          ? {
              ocpErrorClass: ocp.errorClass,
              ocpReasonCode: ocp.reasonCode,
              ocpRecommendedAction: ocp.recommendedAction,
            }
          : {}),
      })
    } catch (err) {
      this.hookFailed = true
      this.hookError = err
      throw err
    }
  }

  async notifyCatch(state: UsageAccountingState, error: unknown): Promise<void> {
    if (this.notified) return
    const code = classifyRelayTerminalCode(error)
    try {
      await this.notify(state, 'failed', code, error)
    } catch (hookErr) {
      void hookErr
    }
  }
}

export interface RecoveredXmlTool {
  id: string
  name: string
  input: RelayJsonObject
}

export interface ToolRecoveryDefinition {
  name: string
  inputSchema: RelayJsonObject
}

export function advertisedTools(tools: unknown): ToolRecoveryDefinition[] {
  if (!Array.isArray(tools)) return []
  return tools.flatMap((raw) => {
    if (!isPlainObj(raw)) return []
    const name = raw.name
    if (typeof name !== 'string' || !name) return []
    const inputSchema = isPlainObj(raw.input_schema) ? raw.input_schema : {}
    return [{ name, inputSchema }]
  })
}

function schemaMatchesInput(schema: RelayJsonObject, input: RelayJsonObject): boolean {
  if (Object.keys(schema).length === 0) return false
  try {
    return toolSchemaValidator.validate(schema, input) === true
  } catch {
    return false
  }
}

export function firstJsonObject(text: string): string | null {
  const start = text.indexOf('{')
  if (start < 0) return null
  let depth = 0
  let inString = false
  let escaped = false
  for (let index = start; index < text.length; index++) {
    const char = text[index]
    if (inString) {
      if (escaped) escaped = false
      else if (char === '\\') escaped = true
      else if (char === '"') inString = false
      continue
    }
    if (char === '"') {
      inString = true
      continue
    }
    if (char === '{') depth++
    else if (char === '}') {
      depth--
      if (depth === 0) return text.slice(start, index + 1)
    }
  }
  return null
}

function mintRecoveredTool(name: string, input: RelayJsonObject): RecoveredXmlTool {
  return { id: `toolu_${randomBytes(16).toString('hex')}`, name, input }
}

function validateNamedToolCandidate(
  rawName: string,
  rawInput: unknown,
  allowed: ReadonlyMap<string, string>,
  schemas: ReadonlyMap<string, RelayJsonObject>,
): RecoveredXmlTool | null {
  const canonical = allowed.get(rawName.toLowerCase())
  const schema = schemas.get(rawName.toLowerCase())
  if (!canonical || !schema || !isPlainObj(rawInput)) return null
  if (!schemaMatchesInput(schema, rawInput)) return null
  return mintRecoveredTool(canonical, rawInput)
}

function recoverStrictXmlToolBlocks(
  text: string,
  allowed: ReadonlyMap<string, string>,
  schemas: ReadonlyMap<string, RelayJsonObject>,
): { visible: string; tools: RecoveredXmlTool[] } {
  const pattern = /<tool_(use|call)\b([^>]*)>([\s\S]*?)<\/tool_\1>/gi
  const trimmed = text.trim()
  const matches = [...trimmed.matchAll(pattern)]
  let cursor = 0
  const xmlOnly =
    matches.length > 0 &&
    matches.every((match) => {
      const index = match.index ?? 0
      const gapIsWhitespace = trimmed.slice(cursor, index).trim() === ''
      cursor = index + match[0].length
      return gapIsWhitespace
    }) &&
    trimmed.slice(cursor).trim() === ''
  if (!xmlOnly) return { visible: text, tools: [] }

  const tools: RecoveredXmlTool[] = []
  const visible = trimmed.replace(pattern, (_full, _kind: string, attrs: string, body: string) => {
    const nameMatch = /\bname\s*=\s*(?:"([^"]+)"|'([^']+)')/i.exec(attrs)
    let name = nameMatch?.[1] ?? nameMatch?.[2] ?? ''
    let input: unknown = {}
    try {
      const parsed: unknown = body.trim() ? JSON.parse(body.trim()) : {}
      if (!name && isPlainObj(parsed)) {
        if (typeof parsed.name === 'string') name = parsed.name
        input = parsed.arguments ?? parsed.input ?? {}
      } else {
        input = parsed
      }
    } catch {
      return ''
    }
    const candidate = validateNamedToolCandidate(
      name,
      isPlainObj(input) ? input : {},
      allowed,
      schemas,
    )
    if (candidate) tools.push(candidate)
    return ''
  })
  return { visible, tools }
}

function tryRecoverNameInputControl(
  visible: string,
  allowed: ReadonlyMap<string, string>,
  schemas: ReadonlyMap<string, RelayJsonObject>,
): RecoveredXmlTool | null {
  const nameInput = /^\s*name\s+([A-Za-z0-9_.:-]+)\s*\ninput\s*:?[ \t]*/i.exec(visible)
  if (!nameInput) return null
  const rawName = nameInput[1] ?? ''
  const rest = visible.slice(nameInput[0].length)
  const object = firstJsonObject(rest)
  if (!object || !rest.trimStart().startsWith(object)) return null
  try {
    return validateNamedToolCandidate(rawName, JSON.parse(object), allowed, schemas)
  } catch {
    return null
  }
}

function tryRecoverCompactControl(
  visible: string,
  allowed: ReadonlyMap<string, string>,
  schemas: ReadonlyMap<string, RelayJsonObject>,
): RecoveredXmlTool | null {
  const compact = /^\s*tool_call:\s*(\{[^\n]*\})\s*$/i.exec(visible)
  if (!compact?.[1]) return null
  try {
    const parsed: unknown = JSON.parse(compact[1])
    if (!isPlainObj(parsed)) return null
    const rawName = typeof parsed.name === 'string' ? parsed.name : ''
    const rawInput = parsed.arguments ?? parsed.input ?? {}
    return validateNamedToolCandidate(rawName, rawInput, allowed, schemas)
  } catch {
    return null
  }
}

function tryRecoverColonOrBareJsonControl(
  visible: string,
  definitions: readonly ToolRecoveryDefinition[],
  allowed: ReadonlyMap<string, string>,
  schemas: ReadonlyMap<string, RelayJsonObject>,
): RecoveredXmlTool | null {
  const colon = /^\s*:\s*([A-Za-z0-9_.:-]+)\s*\ninput:\s*(\{[\s\S]*\})\s*$/i.exec(visible)
  if (colon?.[1] && colon[2]) {
    try {
      return validateNamedToolCandidate(colon[1], JSON.parse(colon[2]), allowed, schemas)
    } catch {
      return null
    }
  }
  const object = firstJsonObject(visible)
  if (!object || visible.trim() !== object) return null
  try {
    const parsed: unknown = JSON.parse(object)
    if (!isPlainObj(parsed)) return null
    const matches = definitions.filter((tool) => schemaMatchesInput(tool.inputSchema, parsed))
    return matches.length === 1 ? mintRecoveredTool(matches[0]!.name, parsed) : null
  } catch {
    return null
  }
}

export function recoverXmlToolCalls(
  text: string,
  allowedTools: readonly ToolRecoveryDefinition[],
): { text: string; tools: RecoveredXmlTool[] } {
  const definitions = [...allowedTools]
  const allowed = new Map(definitions.map((tool) => [tool.name.toLowerCase(), tool.name]))
  const schemas = new Map(definitions.map((tool) => [tool.name.toLowerCase(), tool.inputSchema]))

  const xmlRes = recoverStrictXmlToolBlocks(text, allowed, schemas)
  const tools = [...xmlRes.tools]
  let visible = xmlRes.visible

  if (tools.length === 0) {
    const byNameInput = tryRecoverNameInputControl(visible, allowed, schemas)
    if (byNameInput) {
      tools.push(byNameInput)
      visible = ''
    }
  }
  const byCompact = tryRecoverCompactControl(visible, allowed, schemas)
  if (byCompact) {
    tools.push(byCompact)
    visible = ''
  }
  if (tools.length === 0) {
    const byFallback = tryRecoverColonOrBareJsonControl(visible, definitions, allowed, schemas)
    if (byFallback) {
      tools.push(byFallback)
      visible = ''
    }
  }
  return { text: visible.trim(), tools }
}

export function looksLikeInvalidToolIntent(
  text: string,
  allowedTools: readonly ToolRecoveryDefinition[],
): boolean {
  const trimmed = text.trim()
  if (/^<tool_(?:use|call)\b/i.test(trimmed)) return true
  if (!/^(?:example|for example)\s*:/i.test(trimmed) && /<tool_(?:use|call)\b/i.test(trimmed)) {
    return true
  }
  if (/^tool_call\s*:/i.test(trimmed)) return true
  if (/^:\s*[A-Za-z0-9_.:-]+\s*\ninput:/i.test(trimmed)) return true
  if (/^name\s+[A-Za-z0-9_.:-]+\s*\ninput\s*:?/i.test(trimmed)) return true
  const compactName = /^([A-Za-z0-9_.:-]+)\s*:/i.exec(trimmed)?.[1]
  if (
    compactName &&
    allowedTools.some((tool) => tool.name.toLowerCase() === compactName.toLowerCase())
  ) {
    return true
  }
  const bashAdvertised = allowedTools.some((tool) => tool.name.toLowerCase() === 'bash')
  if (
    bashAdvertised &&
    trimmed.length > 0 &&
    trimmed.length <= 2_000 &&
    !trimmed.includes('\n') &&
    !trimmed.includes('```') &&
    (/\s(?:&&|\|\||;)\s/.test(trimmed) || /\s\|\s/.test(trimmed))
  ) {
    return true
  }
  const object = firstJsonObject(trimmed)
  if (!object || !trimmed.startsWith(object)) return false
  try {
    const parsed: unknown = JSON.parse(object)
    if (!isPlainObj(parsed)) return false
    return allowedTools.filter((tool) => schemaMatchesInput(tool.inputSchema, parsed)).length === 1
  } catch {
    return false
  }
}

export function correctedToolBody(
  body: RelayAnthropicMessagesBody,
  invalidResponse: string,
): RelayAnthropicMessagesBody {
  const messages = Array.isArray(body.messages) ? [...body.messages] : []
  messages.push({ role: 'assistant', content: invalidResponse })
  messages.push({
    role: 'user',
    content:
      'FORMAT ERROR: your previous response attempted or ambiguously resembled a tool call but was not executable. ' +
      'If a tool is intended, return your ENTIRE response as exactly one ' +
      '<tool_use name="TOOL_NAME">{"argument":"value"}</tool_use> block. ' +
      'If no tool is intended, answer as a normal explanatory sentence. ' +
      'Never emit prose around a tool block, a bare command/control, or an invented tool result.',
  })
  return { ...body, messages }
}
