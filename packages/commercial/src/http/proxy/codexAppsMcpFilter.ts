/**
 * Fail-closed JSON-RPC allowlist filter and file-upload metadata guard for
 * official ChatGPT `codex_apps` (`/ps/mcp`) and `/files` relay paths.
 *
 * Scope (enabled only when `OC_CODEX_RELAY_APPS_PLUGINS=1` on official OAuth
 * upstream):
 *  - `/ps/mcp`: only allows MCP session handshake/liveness (`initialize`,
 *    `notifications/initialized`, `notifications/cancelled`, `ping`), filtered
 *    `tools/list` (keeping ONLY `ALLOWED_CODEX_APPS_MCP_TOOLS`), and
 *    allowlisted `tools/call` (`video_understanding.*`). Every other tool or
 *    method (Gmail, Drive, GitHub, Figma, Canva, Sound, Sites, resources/read,
 *    JSON-RPC batch arrays, etc.) is rejected locally without hitting upstream.
 *  - `/files` & `/files/:id/uploaded`: allows Codex CLI's 3-step file upload
 *    registration/finalization for `use_case === "codex"` (and allowlisted
 *    `codex_connector_id` when supplied), while blocking file listing/reads/
 *    deletes and non-codex upload use cases.
 */

import type { IncomingMessage, ServerResponse } from 'node:http'
import { createLimitRegistry, type LimitOnHit, type LimitTier } from '@openclaude/kernel'
import type { Logger } from '../../logging/logger.js'
import { readBoundedResponseBody } from './upstreamCodexImage.js'

const _lim = createLimitRegistry()
const regLimit = (
  id: string,
  value: number,
  rationale: string,
  tier: LimitTier = 'L0_physical',
  onHit: LimitOnHit = 'fail_loud',
): number => {
  _lim.register({ id, domain: 'commercial.codex_apps_mcp_filter', tier, unit: 'bytes', rationale, onHit, owner: 'llm-proxy', value })
  return _lim.resolve(id)
}

export const ALLOWED_CODEX_APPS_CONNECTOR_IDS = new Set<string>([
  'connector_openai_video_tool',
])

export const ALLOWED_CODEX_APPS_MCP_TOOLS = new Set<string>([
  'video_understanding.get_metadata',
  'video_understanding.video_view',
  'video_understanding.video_tool_info',
])

export const OFFICIAL_CODEX_FILE_UPLOADED_RE = /^\/files\/[A-Za-z0-9][A-Za-z0-9_.-]{0,127}\/uploaded$/

export const MAX_MCP_REQUEST_BODY_BYTES = regLimit(
  'commercial.codex_apps_mcp_filter.max_mcp_request_body_bytes',
  1 * 1024 * 1024,
  'Maximum buffered JSON-RPC POST body size for /ps/mcp allowlist inspection',
)
export const MAX_MCP_TOOLS_LIST_RESPONSE_BYTES = regLimit(
  'commercial.codex_apps_mcp_filter.max_mcp_tools_list_response_bytes',
  16 * 1024 * 1024,
  'Maximum buffered upstream tools/list response size (live ChatGPT catalog is ~2.4 MiB) before allowlist filtering',
)
export const MAX_FILE_META_REQUEST_BODY_BYTES = regLimit(
  'commercial.codex_apps_mcp_filter.max_file_meta_request_body_bytes',
  64 * 1024,
  'Maximum JSON metadata body size for /files and /files/:id/uploaded relay validation',
)
export const MAX_OPENAI_FILE_SIZE_BYTES = regLimit(
  'commercial.codex_apps_mcp_filter.max_openai_file_size_bytes',
  512 * 1024 * 1024,
  'Upstream OpenAI Codex file upload limit (OPENAI_FILE_UPLOAD_LIMIT_BYTES in codex-api)',
  'L1_protocol',
)

export type JsonRpcId = string | number | null

export function isOfficialCodexAppsOrFilesSuffix(method: string, decoded: string): boolean {
  if (decoded === '/ps/mcp') {
    return method === 'GET' || method === 'POST' || method === 'DELETE'
  }
  if (method === 'POST') {
    return decoded === '/files' || OFFICIAL_CODEX_FILE_UPLOADED_RE.test(decoded)
  }
  return false
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function extractJsonRpcId(value: unknown): JsonRpcId {
  if (typeof value === 'string') return value
  if (typeof value === 'number' && Number.isFinite(value)) return value
  return null
}

function jsonRpcError(id: JsonRpcId, code: number, message: string): string {
  return JSON.stringify({ jsonrpc: '2.0', id, error: { code, message } })
}

function jsonRpcResult(id: JsonRpcId, result: Record<string, unknown>): string {
  return JSON.stringify({ jsonrpc: '2.0', id, result })
}

export type McpRequestDecision =
  | {
      action: 'forward'
      filterToolsList: boolean
      requestId: JsonRpcId
      method: string
      toolName?: string
    }
  | {
      action: 'respond_local'
      status: number
      body: string
      contentType?: string
      blocked?: boolean
      blockedMethod?: string
      blockedTool?: string
    }

const PASSTHROUGH_MCP_METHODS = new Set<string>([
  'initialize',
  'notifications/initialized',
  'notifications/cancelled',
  'ping',
])

const EMPTY_LIST_MCP_RESULTS: Record<string, Record<string, unknown>> = {
  'resources/list': { resources: [] },
  'resources/templates/list': { resourceTemplates: [] },
  'prompts/list': { prompts: [] },
}

export function inspectCodexAppsMcpRequest(rawBody: Buffer): McpRequestDecision {
  let parsed: unknown
  try {
    parsed = JSON.parse(rawBody.toString('utf8'))
  } catch {
    return {
      action: 'respond_local',
      status: 200,
      contentType: 'application/json; charset=utf-8',
      body: jsonRpcError(null, -32600, 'invalid mcp request'),
      blocked: true,
      blockedMethod: 'invalid_json',
    }
  }
  if (!isPlainObject(parsed)) {
    // Reject JSON-RPC batch arrays and non-objects so disallowed calls cannot
    // be smuggled alongside an allowed method in a single POST.
    return {
      action: 'respond_local',
      status: 200,
      contentType: 'application/json; charset=utf-8',
      body: jsonRpcError(null, -32600, 'invalid mcp request'),
      blocked: true,
      blockedMethod: Array.isArray(parsed) ? 'jsonrpc_batch' : 'non_object',
    }
  }

  const id = extractJsonRpcId(parsed.id)
  const method = typeof parsed.method === 'string' ? parsed.method : ''

  if (PASSTHROUGH_MCP_METHODS.has(method)) {
    return { action: 'forward', filterToolsList: false, requestId: id, method }
  }
  if (method === 'tools/list') {
    return { action: 'forward', filterToolsList: true, requestId: id, method }
  }
  if (method === 'notifications/roots/list_changed') {
    return { action: 'respond_local', status: 204, body: '' }
  }
  if (method in EMPTY_LIST_MCP_RESULTS) {
    return {
      action: 'respond_local',
      status: 200,
      contentType: 'application/json; charset=utf-8',
      body: jsonRpcResult(id, EMPTY_LIST_MCP_RESULTS[method]!),
    }
  }
  if (method === 'tools/call') {
    const params = parsed.params
    const toolName = isPlainObject(params) && typeof params.name === 'string' ? params.name : ''
    if (toolName && ALLOWED_CODEX_APPS_MCP_TOOLS.has(toolName)) {
      return { action: 'forward', filterToolsList: false, requestId: id, method, toolName }
    }
    return {
      action: 'respond_local',
      status: 200,
      contentType: 'application/json; charset=utf-8',
      body: jsonRpcError(id, -32601, 'mcp tool not allowed by relay policy'),
      blocked: true,
      blockedMethod: method,
      blockedTool: toolName || 'missing_name',
    }
  }

  return {
    action: 'respond_local',
    status: 200,
    contentType: 'application/json; charset=utf-8',
    body: jsonRpcError(id, -32601, 'mcp method not allowed by relay policy'),
    blocked: true,
    blockedMethod: method || 'missing_method',
  }
}

export type FileRequestCheck =
  | { ok: true }
  | { ok: false; status: 400 | 403; code: string; message: string }

export function inspectCodexFileCreateRequest(rawBody: Buffer): FileRequestCheck {
  let parsed: unknown
  try {
    parsed = JSON.parse(rawBody.toString('utf8'))
  } catch {
    return { ok: false, status: 400, code: 'INVALID_CODEX_FILE_REQUEST', message: 'invalid file upload request json' }
  }
  if (!isPlainObject(parsed)) {
    return { ok: false, status: 400, code: 'INVALID_CODEX_FILE_REQUEST', message: 'file upload request must be a json object' }
  }
  const fileName = parsed.file_name
  if (typeof fileName !== 'string' || fileName.trim().length === 0 || fileName.length > 512 || fileName.includes('\u0000')) {
    return { ok: false, status: 400, code: 'INVALID_CODEX_FILE_REQUEST', message: 'invalid file_name' }
  }
  const fileSize = parsed.file_size
  if (typeof fileSize !== 'number' || !Number.isInteger(fileSize) || fileSize <= 0 || fileSize > MAX_OPENAI_FILE_SIZE_BYTES) {
    return { ok: false, status: 400, code: 'INVALID_CODEX_FILE_REQUEST', message: 'invalid file_size' }
  }
  if (parsed.use_case !== 'codex') {
    return { ok: false, status: 403, code: 'CODEX_FILE_UPLOAD_NOT_ALLOWED', message: 'only use_case=codex file uploads are allowed' }
  }
  const connectorId = parsed.codex_connector_id
  if (connectorId !== undefined) {
    if (typeof connectorId !== 'string' || !ALLOWED_CODEX_APPS_CONNECTOR_IDS.has(connectorId)) {
      return { ok: false, status: 403, code: 'CODEX_FILE_UPLOAD_NOT_ALLOWED', message: 'connector not allowed for file upload' }
    }
  }
  const actionName = parsed.codex_action_name
  if (actionName !== undefined && (typeof actionName !== 'string' || actionName.trim().length === 0 || actionName.length > 128)) {
    return { ok: false, status: 400, code: 'INVALID_CODEX_FILE_REQUEST', message: 'invalid codex_action_name' }
  }
  return { ok: true }
}

export function inspectCodexFileUploadedRequest(rawBody: Buffer): FileRequestCheck {
  if (rawBody.length === 0) return { ok: true }
  let parsed: unknown
  try {
    parsed = JSON.parse(rawBody.toString('utf8'))
  } catch {
    return { ok: false, status: 400, code: 'INVALID_CODEX_FILE_REQUEST', message: 'invalid file finalize request json' }
  }
  if (!isPlainObject(parsed)) {
    return { ok: false, status: 400, code: 'INVALID_CODEX_FILE_REQUEST', message: 'file finalize request must be a json object' }
  }
  return { ok: true }
}

function isAllowedCodexAppsToolDescriptor(tool: unknown): boolean {
  if (!isPlainObject(tool) || typeof tool.name !== 'string') return false
  if (!ALLOWED_CODEX_APPS_MCP_TOOLS.has(tool.name)) return false
  if (isPlainObject(tool._meta) && typeof tool._meta.connector_id === 'string') {
    return ALLOWED_CODEX_APPS_CONNECTOR_IDS.has(tool._meta.connector_id)
  }
  return true
}

function filterToolsListMessage(
  msg: unknown,
): { ok: true; message: Record<string, unknown>; totalTools: number; keptTools: number } | { ok: false; reason: string } {
  if (!isPlainObject(msg)) {
    return { ok: false, reason: 'non_object_message' }
  }
  if ('error' in msg && msg.error !== undefined && !('result' in msg)) {
    return { ok: true, message: msg, totalTools: 0, keptTools: 0 }
  }
  const result = msg.result
  if (!isPlainObject(result) || !Array.isArray(result.tools)) {
    return { ok: false, reason: 'missing_result_tools' }
  }
  const kept = result.tools.filter(isAllowedCodexAppsToolDescriptor)
  const nextResult: Record<string, unknown> = { ...result, tools: kept }
  // Prevent Codex from paginating further pages of filtered tools.
  delete nextResult.nextCursor
  return {
    ok: true,
    message: { ...msg, result: nextResult },
    totalTools: result.tools.length,
    keptTools: kept.length,
  }
}

export type FilterToolsListResult =
  | { ok: true; body: Buffer; contentType: string; totalTools: number; keptTools: number }
  | { ok: false; reason: string }

function filterSseToolsList(rawText: string): FilterToolsListResult {
  const blocks = rawText.split(/\r?\n\r?\n/)
  const outBlocks: string[] = []
  let sawResponse = false
  let totalTools = 0
  let keptTools = 0

  for (const block of blocks) {
    if (!block.trim()) continue
    const metaLines: string[] = []
    const dataLines: string[] = []
    for (const rawLine of block.split(/\r?\n/)) {
      if (rawLine.startsWith(':')) continue
      if (rawLine.startsWith('data:')) {
        dataLines.push(rawLine.slice(5).replace(/^ /, ''))
      } else if (/^(?:event|id|retry):/.test(rawLine)) {
        metaLines.push(rawLine)
      }
    }
    if (dataLines.length === 0) continue
    let parsed: unknown
    try {
      parsed = JSON.parse(dataLines.join('\n'))
    } catch {
      return { ok: false, reason: 'invalid_sse_json' }
    }
    if (!isPlainObject(parsed)) {
      return { ok: false, reason: 'non_object_sse_event' }
    }
    if ('result' in parsed || 'error' in parsed) {
      const filtered = filterToolsListMessage(parsed)
      if (!filtered.ok) return filtered
      sawResponse = true
      totalTools += filtered.totalTools
      keptTools += filtered.keptTools
      outBlocks.push([...metaLines, `data: ${JSON.stringify(filtered.message)}`].join('\n'))
    } else if (parsed.method === 'notifications/progress') {
      outBlocks.push([...metaLines, `data: ${JSON.stringify(parsed)}`].join('\n'))
    }
  }

  if (!sawResponse) {
    return { ok: false, reason: 'empty_sse_tools_list' }
  }
  return {
    ok: true,
    body: Buffer.from(`${outBlocks.join('\n\n')}\n\n`, 'utf8'),
    contentType: 'text/event-stream; charset=utf-8',
    totalTools,
    keptTools,
  }
}

export function filterCodexAppsToolsListResponse(
  contentType: string | null,
  rawBody: Buffer,
): FilterToolsListResult {
  const rawText = rawBody.toString('utf8')
  if (/^text\/event-stream(?:\s*;|$)/i.test((contentType ?? '').trim())) {
    return filterSseToolsList(rawText)
  }
  let parsed: unknown
  try {
    parsed = JSON.parse(rawText)
  } catch {
    return { ok: false, reason: 'invalid_json_response' }
  }
  const filtered = filterToolsListMessage(parsed)
  if (!filtered.ok) return filtered
  return {
    ok: true,
    body: Buffer.from(JSON.stringify(filtered.message), 'utf8'),
    contentType: 'application/json; charset=utf-8',
    totalTools: filtered.totalTools,
    keptTools: filtered.keptTools,
  }
}

class RequestBodyTooLargeError extends Error {
  constructor(limitBytes: number) {
    super(`request body exceeds ${limitBytes} bytes`)
    this.name = 'RequestBodyTooLargeError'
  }
}

async function readSmallRequestBody(req: IncomingMessage, maxBytes: number): Promise<Buffer> {
  const chunks: Buffer[] = []
  let total = 0
  for await (const chunk of req) {
    const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)
    total += buf.length
    if (total > maxBytes) throw new RequestBodyTooLargeError(maxBytes)
    chunks.push(buf)
  }
  return Buffer.concat(chunks)
}

function sendRelayJsonError(
  res: ServerResponse,
  status: number,
  code: string,
  message: string,
  requestId: string,
): void {
  if (res.writableEnded || res.destroyed) return
  res.statusCode = status
  res.setHeader('Content-Type', 'application/json; charset=utf-8')
  res.end(JSON.stringify({ error: { code, message }, requestId }))
}

export interface CodexAppsGuardResult {
  handled: boolean
  bufferedBody: string | null
  filterToolsList: boolean
  mcpRequestId: JsonRpcId
}

const PASS_THROUGH_GUARD: CodexAppsGuardResult = {
  handled: false,
  bufferedBody: null,
  filterToolsList: false,
  mcpRequestId: null,
}

const HANDLED_GUARD: CodexAppsGuardResult = {
  handled: true,
  bufferedBody: null,
  filterToolsList: false,
  mcpRequestId: null,
}

function handleMcpPostDecision(
  rawBody: Buffer,
  res: ServerResponse,
  log: Logger,
): CodexAppsGuardResult {
  const decision = inspectCodexAppsMcpRequest(rawBody)
  if (decision.action === 'respond_local') {
    if (decision.blocked) {
      log.warn('codex_apps_mcp_blocked', {
        blockedMethod: decision.blockedMethod ?? null,
        blockedTool: decision.blockedTool ?? null,
      })
    }
    if (!res.writableEnded && !res.destroyed) {
      res.statusCode = decision.status
      if (decision.contentType) res.setHeader('Content-Type', decision.contentType)
      res.end(decision.body)
    }
    return HANDLED_GUARD
  }
  return {
    handled: false,
    bufferedBody: rawBody.toString('utf8'),
    filterToolsList: decision.filterToolsList,
    mcpRequestId: decision.requestId,
  }
}

function handleFilePostCheck(
  rawBody: Buffer,
  res: ServerResponse,
  opts: { isFileCreate: boolean; suffix: string; requestId: string; log: Logger },
): CodexAppsGuardResult {
  const fileCheck = opts.isFileCreate
    ? inspectCodexFileCreateRequest(rawBody)
    : inspectCodexFileUploadedRequest(rawBody)
  if (!fileCheck.ok) {
    opts.log.warn('codex_file_upload_rejected', { suffix: opts.suffix, code: fileCheck.code })
    sendRelayJsonError(res, fileCheck.status, fileCheck.code, fileCheck.message, opts.requestId)
    return HANDLED_GUARD
  }
  return {
    handled: false,
    bufferedBody: rawBody.toString('utf8'),
    filterToolsList: false,
    mcpRequestId: null,
  }
}

async function readGuardedBody(
  req: IncomingMessage,
  res: ServerResponse,
  maxBytes: number,
  requestId: string,
): Promise<Buffer | null> {
  try {
    return await readSmallRequestBody(req, maxBytes)
  } catch (err) {
    if (req.aborted || res.destroyed || res.writableEnded) return null
    const status = err instanceof RequestBodyTooLargeError ? 413 : 400
    const code = err instanceof RequestBodyTooLargeError ? 'REQUEST_BODY_TOO_LARGE' : 'INVALID_CODEX_RELAY_REQUEST'
    sendRelayJsonError(res, status, code, err instanceof Error ? err.message : 'invalid request body', requestId)
    return null
  }
}

export async function guardCodexAppsOrFilesRequest(
  req: IncomingMessage,
  res: ServerResponse,
  opts: {
    appsPluginsEnabled: boolean
    isRoute: boolean
    method: string
    suffix: string
    requestId: string
    log: Logger
  },
): Promise<CodexAppsGuardResult> {
  if (!opts.appsPluginsEnabled || opts.isRoute || opts.method !== 'POST') {
    return PASS_THROUGH_GUARD
  }
  const isMcpPost = opts.suffix === '/ps/mcp'
  const isFileCreate = opts.suffix === '/files'
  const isFileUploaded = OFFICIAL_CODEX_FILE_UPLOADED_RE.test(opts.suffix)
  if (!isMcpPost && !isFileCreate && !isFileUploaded) {
    return PASS_THROUGH_GUARD
  }

  const maxBytes = isMcpPost ? MAX_MCP_REQUEST_BODY_BYTES : MAX_FILE_META_REQUEST_BODY_BYTES
  const rawBody = await readGuardedBody(req, res, maxBytes, opts.requestId)
  if (rawBody === null) return HANDLED_GUARD
  if (isMcpPost) return handleMcpPostDecision(rawBody, res, opts.log)
  return handleFilePostCheck(rawBody, res, {
    isFileCreate,
    suffix: opts.suffix,
    requestId: opts.requestId,
    log: opts.log,
  })
}

export async function writeFilteredCodexToolsListResponse(args: {
  upstream: Response
  res: ServerResponse
  requestId: string
  mcpRequestId: JsonRpcId
  copyHeaders: (from: Headers, res: ServerResponse, requestId: string) => void
  log: Logger
}): Promise<boolean> {
  const { upstream, res, requestId, mcpRequestId, copyHeaders, log } = args
  if (upstream.status < 200 || upstream.status >= 300) {
    return false
  }
  let rawBody: Buffer
  try {
    rawBody = await readBoundedResponseBody(upstream, MAX_MCP_TOOLS_LIST_RESPONSE_BYTES)
  } catch (err) {
    log.warn('codex_apps_mcp_tools_filter_failed', {
      reason: 'response_read_failed',
      errorClass: err instanceof Error ? err.name : typeof err,
    })
    res.statusCode = 200
    res.setHeader('x-openclaude-relay-request-id', requestId)
    res.setHeader('Content-Type', 'application/json; charset=utf-8')
    res.end(jsonRpcError(mcpRequestId, -32603, 'mcp tools/list response could not be filtered'))
    return true
  }

  const filtered = filterCodexAppsToolsListResponse(upstream.headers.get('content-type'), rawBody)
  if (!filtered.ok) {
    log.warn('codex_apps_mcp_tools_filter_failed', { reason: filtered.reason })
    res.statusCode = 200
    res.setHeader('x-openclaude-relay-request-id', requestId)
    res.setHeader('Content-Type', 'application/json; charset=utf-8')
    res.end(jsonRpcError(mcpRequestId, -32603, 'mcp tools/list response could not be filtered'))
    return true
  }

  log.info('codex_apps_mcp_tools_filtered', {
    totalTools: filtered.totalTools,
    keptTools: filtered.keptTools,
    filteredOutTools: Math.max(0, filtered.totalTools - filtered.keptTools),
  })
  res.statusCode = upstream.status
  copyHeaders(upstream.headers, res, requestId)
  res.removeHeader('content-encoding')
  res.setHeader('Content-Type', filtered.contentType)
  res.end(filtered.body)
  return true
}
