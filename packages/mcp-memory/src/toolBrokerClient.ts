/**
 * OCV5-915 P3-2 — Loopback ToolBroker MCP execution client (`mcp-memory` L3).
 *
 * Routes registered local CLI MCP tools (`oc_bash`, `oc_grep`, `oc_glob` — plus direct
 * `oc_read`/`oc_find`/`oc_tree` helpers) through `/internal/v3/tool-broker/mcp-execute`
 * when turn-scoped broker config is injected, preserving:
 * - B03: Strict `unconfigured | configured | misconfigured` resolution — ONLY genuinely
 *        unconfigured standalone CLIs fall back to local execution; any partial/corrupt/
 *        unreadable broker config fails closed with zero local execution.
 * - B09: Structured `oc_bash` job outcomes (`status=running job_id=...`, `killed`,
 *        non-zero exit `isError: true`, `cwd`, `lifecycle_class`) and `>256 KiB` spill.
 * - B14: Stable invocation identity extracted from MCP `_meta` / JSON-RPC `requestId`
 *        (NEVER hashing arguments) forwarded to Gateway WAL `idempotencyKey`.
 *
 * Architecture invariants:
 * - Zero `process.env` (takes `env` parameter explicitly)
 * - Zero `node:http` / `fetch` (reuses `postJsonToGateway` from `./gatewayClient.js`)
 * - Zero `syncIo` (`node:fs/promises` only), zero `emptyCatch`, zero `typeEscape`.
 */
import { createHash } from 'node:crypto'
import { constants as fsConstants } from 'node:fs'
import { open } from 'node:fs/promises'
import { isLoopbackBrokerUrl, scrubToolBrokerEnv } from '@openclaude/protocol/exec-env'
import type { EngineTerminalErrorClass } from '@openclaude/protocol/ocp'
import { describeDelegateTransportError, postJsonToGateway } from './gatewayClient.js'

export { scrubToolBrokerEnv }

const TOOL_BROKER_LOCAL_PREFIX = '/internal/v3/tool-broker'

export const MCP_BROKER_ROUTED_TOOLS = [
  'oc_bash',
  'oc_read',
  'oc_grep',
  'oc_glob',
  'oc_find',
  'oc_tree',
] as const

export type McpBrokerRoutedTool = (typeof MCP_BROKER_ROUTED_TOOLS)[number]

const MCP_BROKER_TOOL_SET: ReadonlySet<string> = new Set(MCP_BROKER_ROUTED_TOOLS)
const MCP_TOKEN_HEADER = 'x-openclaude-broker-mcp-token'
const DEFAULT_BROKER_TIMEOUT_MS = 120_000
const CALL_ID_META_KEYS = [
  'claudecode/toolUseId',
  'openclaude/callId',
  'callId',
  'toolUseId',
  'toolCallId',
  'tool_use_id',
] as const
const TURN_ID_META_KEYS = ['openclaude/turnId', 'turnId', 'turn_id'] as const

export interface McpToolTextResult {
  content: Array<{ type: 'text'; text: string }>
  isError?: boolean
  readonly ocpErrorClass?: EngineTerminalErrorClass
  readonly ocpReasonCode?: string
}

export interface McpToolBrokerConfig {
  readonly brokerUrl: string
  readonly mcpToken: string
  readonly tokenFile?: string
  readonly leaseId?: string
  readonly turnId?: string
}

export interface McpToolBrokerRefreshContext {
  readonly brokerUrl: string
  readonly tokenFile?: string
  readonly leaseId?: string
  readonly turnId?: string
  readonly statusCode: 401
  readonly errorCode?: string
}

export type McpToolBrokerRefreshHook = (
  ctx: McpToolBrokerRefreshContext,
) => Promise<string | null | undefined | void> | string | null | undefined | void

export interface McpToolBrokerRenewLogEvent {
  readonly event:
    | 'broker_401_renew_start'
    | 'broker_401_renew_succeeded'
    | 'broker_401_reauth_failed'
  readonly brokerUrl: string
  readonly endpoint: 'mcp-execute' | 'spill-read'
  readonly statusCode: 401
  readonly errorClass: Extract<EngineTerminalErrorClass, 'REAUTH'>
  readonly reasonCode: string
  readonly joinedInFlight?: boolean
  readonly detail?: string
}

export type McpToolBrokerConfigResolution =
  | { readonly state: 'unconfigured' }
  | { readonly state: 'configured'; readonly config: McpToolBrokerConfig }
  | { readonly state: 'misconfigured'; readonly code: string; readonly reason: string }

export interface McpToolCallIdentity {
  readonly callId?: string
  readonly turnId?: string
}

export interface McpSpilledBlobRef {
  readonly type: 'blob_ref'
  readonly blobId: string
  readonly sha256: string
  readonly mimeType: string
  readonly bytes: number
}

export function isMcpBrokerRoutedTool(name: string): name is McpBrokerRoutedTool {
  return MCP_BROKER_TOOL_SET.has(name)
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return false
  const proto = Object.getPrototypeOf(value)
  return proto === Object.prototype || proto === null
}

function isSpilledBlobRef(value: unknown): value is McpSpilledBlobRef {
  return (
    isPlainRecord(value) &&
    value.type === 'blob_ref' &&
    typeof value.blobId === 'string' &&
    typeof value.sha256 === 'string' &&
    typeof value.mimeType === 'string' &&
    typeof value.bytes === 'number'
  )
}

function pickFirstNonEmptyString(
  record: Readonly<Record<string, unknown>> | null,
  keys: readonly string[],
): string | undefined {
  if (!record) return undefined
  for (const key of keys) {
    const val = record[key]
    if (typeof val === 'string' && val.trim().length > 0) return val.trim()
  }
  return undefined
}

/**
 * B14: Extract stable invocation identity from trusted MCP request metadata / JSON-RPC
 * `requestId`. NEVER hashes arguments — two distinct calls with identical args get
 * distinct `callId`s, while a dropped-response retry with the same `_meta` or `requestId`
 * carries the exact same `callId` into Gateway WAL.
 */
export function extractMcpToolCallIdentity(
  reqParams: unknown,
  extra?: { readonly requestId?: string | number } | null,
  env?: Readonly<Record<string, string | undefined>>,
): McpToolCallIdentity {
  const params = isPlainRecord(reqParams) ? reqParams : null
  const meta = params && isPlainRecord(params._meta) ? params._meta : null
  let callId = pickFirstNonEmptyString(meta, CALL_ID_META_KEYS)
  if (!callId && extra && (typeof extra.requestId === 'string' || typeof extra.requestId === 'number')) {
    const rawId = String(extra.requestId).trim()
    if (rawId.length > 0) callId = `mcp_rpc_${rawId}`
  }
  const envTurnId = (env?.OPENCLAUDE_TOOL_BROKER_TURN_ID ?? '').trim()
  const turnId = pickFirstNonEmptyString(meta, TURN_ID_META_KEYS) ?? (envTurnId || undefined)
  return {
    ...(callId ? { callId } : {}),
    ...(turnId ? { turnId } : {}),
  }
}

async function readMcpTokenSource(
  tokenFile: string,
  inlineToken: string,
): Promise<{ readonly ok: true; readonly token: string } | { readonly ok: false; readonly code: string; readonly reason: string }> {
  if (!tokenFile) return { ok: true, token: inlineToken }
  const res = await readSecureTokenFile(tokenFile, [])
  if (!res.ok) {
    const code = res.reasonCode === 'REAUTH_BROKER_TOKEN_UNREADABLE' ? 'TOOL_BROKER_TOKEN_FILE_UNREADABLE' : res.reasonCode
    return { ok: false, code, reason: res.detail }
  }
  return { ok: true, token: res.token }
}

function readTrimmedEnv(env: Readonly<Record<string, string | undefined>>, key: string): string {
  return (env[key] ?? '').trim()
}

/**
 * B03: Discriminated resolution separating genuinely unconfigured standalone CLIs from
 * configured-but-broken broker environments (which MUST fail closed with zero local exec).
 */
export async function resolveMcpToolBrokerConfigState(
  env: Readonly<Record<string, string | undefined>>,
): Promise<McpToolBrokerConfigResolution> {
  const brokerUrlRaw = readTrimmedEnv(env, 'OPENCLAUDE_TOOL_BROKER_URL')
  const tokenFile = readTrimmedEnv(env, 'OPENCLAUDE_TOOL_BROKER_MCP_TOKEN_FILE')
  const inlineToken = readTrimmedEnv(env, 'OPENCLAUDE_TOOL_BROKER_MCP_TOKEN')
  const leaseId = readTrimmedEnv(env, 'OPENCLAUDE_TOOL_BROKER_LEASE_ID') || undefined
  const turnId = readTrimmedEnv(env, 'OPENCLAUDE_TOOL_BROKER_TURN_ID') || undefined
  const requiredFlag = readTrimmedEnv(env, 'OPENCLAUDE_TOOL_BROKER_REQUIRED')

  const hasSignal =
    [brokerUrlRaw, tokenFile, inlineToken, leaseId ?? '', turnId ?? ''].some(Boolean) ||
    requiredFlag === '1' ||
    requiredFlag === 'true'
  if (!hasSignal) return { state: 'unconfigured' }
  if (!brokerUrlRaw) {
    return {
      state: 'misconfigured',
      code: 'TOOL_BROKER_URL_MISSING',
      reason: 'ToolBroker configuration present but OPENCLAUDE_TOOL_BROKER_URL is missing',
    }
  }
  if (!isLoopbackBrokerUrl(brokerUrlRaw)) {
    return {
      state: 'misconfigured',
      code: 'TOOL_BROKER_URL_INVALID',
      reason: 'OPENCLAUDE_TOOL_BROKER_URL must be a loopback http:// URL',
    }
  }
  const tokenRead = await readMcpTokenSource(tokenFile, inlineToken)
  if (!tokenRead.ok) {
    return { state: 'misconfigured', code: tokenRead.code, reason: tokenRead.reason }
  }
  if (!tokenRead.token.startsWith('octm1.')) {
    return {
      state: 'misconfigured',
      code: 'TOOL_BROKER_TOKEN_INVALID',
      reason: 'ToolBroker MCP credential is missing or does not start with octm1.',
    }
  }
  return {
    state: 'configured',
    config: {
      brokerUrl: brokerUrlRaw.replace(/\/+$/, ''),
      mcpToken: tokenRead.token,
      ...(tokenFile ? { tokenFile } : {}),
      ...(leaseId ? { leaseId } : {}),
      ...(turnId ? { turnId } : {}),
    },
  }
}

export async function resolveMcpToolBrokerConfig(
  env: Readonly<Record<string, string | undefined>>,
): Promise<McpToolBrokerConfig | null> {
  const res = await resolveMcpToolBrokerConfigState(env)
  return res.state === 'configured' ? res.config : null
}

function formatMcpBrokerErrorResult(
  toolName: string,
  result: Record<string, unknown>,
  status: string,
): McpToolTextResult {
  const code = typeof result.errorCode === 'string' ? result.errorCode : status.toUpperCase()
  const msg = typeof result.errorMessage === 'string' ? result.errorMessage : `${toolName} failed (${status})`
  const detachedCard = isPlainRecord(result.detachedCard) ? result.detachedCard : null
  const suffix =
    detachedCard && typeof detachedCard.approvalId === 'string'
      ? `\napproval_id=${detachedCard.approvalId}`
      : ''
  return { content: [{ type: 'text', text: `${toolName}: [${code}] ${msg}${suffix}` }], isError: true }
}

function formatSpilledBlobPayload(output: McpSpilledBlobRef, previewRaw: unknown): McpToolTextResult {
  const preview = typeof previewRaw === 'string' ? previewRaw : ''
  const header = `[tool-broker:spilled blob_id=${output.blobId} bytes=${output.bytes} sha256=${output.sha256} mime=${output.mimeType}]`
  const blobJson = JSON.stringify(output)
  const body = preview ? `${header}\n${blobJson}\n--- preview ---\n${preview}` : `${header}\n${blobJson}`
  return { content: [{ type: 'text', text: body }] }
}

export function formatMcpBrokerExecutePayload(
  toolName: string,
  payload: unknown,
): McpToolTextResult {
  if (!isPlainRecord(payload)) {
    return { content: [{ type: 'text', text: `${toolName}: malformed ToolBroker response` }], isError: true }
  }
  const result = isPlainRecord(payload.result) ? payload.result : null
  if (!result) {
    const code = typeof payload.errorCode === 'string' ? payload.errorCode : 'TOOL_BROKER_ERROR'
    const msg = typeof payload.errorMessage === 'string' ? payload.errorMessage : 'ToolBroker rejected call'
    return { content: [{ type: 'text', text: `${toolName}: [${code}] ${msg}` }], isError: true }
  }
  const status = typeof result.status === 'string' ? result.status : 'error'
  if (status !== 'ok') return formatMcpBrokerErrorResult(toolName, result, status)

  const output = result.output
  if (isSpilledBlobRef(output)) return formatSpilledBlobPayload(output, payload.preview)
  if (isPlainRecord(output) && typeof output.text === 'string') {
    return output.isError === true
      ? { content: [{ type: 'text', text: output.text }], isError: true }
      : { content: [{ type: 'text', text: output.text }] }
  }
  if (typeof output === 'string') return { content: [{ type: 'text', text: output }] }
  return { content: [{ type: 'text', text: output === undefined ? '' : JSON.stringify(output) }] }
}

type TokenRenewOutcome =
  | { readonly status: 'renewed'; readonly token: string }
  | { readonly status: 'unchanged'; readonly reasonCode: string; readonly detail: string }
  | { readonly status: 'failed'; readonly reasonCode: string; readonly detail: string }

type BrokerPostOutcome =
  | {
      readonly kind: 'response'
      readonly res: { readonly statusCode: number; readonly body: string }
      readonly tokensUsed: readonly string[]
    }
  | {
      readonly kind: 'reauth_failed'
      readonly errorClass: Extract<EngineTerminalErrorClass, 'REAUTH'>
      readonly reasonCode: string
      readonly brokerErrorCode: string
      readonly detail: string
    }

const inFlightTokenRenews = new Map<string, Promise<TokenRenewOutcome>>()

export function redactBrokerSecrets(
  text: string,
  explicitSecrets: readonly (string | undefined)[] = [],
): string {
  let out = text
  for (const secret of explicitSecrets) {
    if (typeof secret === 'string' && secret.length > 0) {
      out = out.split(secret).join('[REDACTED_TOKEN]')
    }
  }
  return out
    .replace(/\boct[mhk]1\.[^\s"'`,;)}\]]+/g, '[REDACTED_TOKEN]')
    .replace(/\b(Bearer\s+)\S+/gi, '$1[REDACTED_TOKEN]')
    .replace(/(x-openclaude-broker-[a-z-]+\s*:\s*)\S+/gi, '$1[REDACTED_TOKEN]')
}

function tokenFingerprint(token: string): string {
  return createHash('sha256').update(token).digest('hex').slice(0, 16)
}

function buildRenewFlightKey(cfg: McpToolBrokerConfig): string {
  return `${cfg.brokerUrl}\u0000${cfg.tokenFile ?? '<inline>'}\u0000${tokenFingerprint(cfg.mcpToken)}`
}

function emitRenewLog(
  onLog: ((event: McpToolBrokerRenewLogEvent) => void) | undefined,
  event: McpToolBrokerRenewLogEvent,
): void {
  if (!onLog) return
  try {
    onLog(event)
  } catch {
    // best-effort: a diagnostic observer must not interrupt broker authentication
  }
}

function parseBrokerErrorBody(
  body: string,
  tokensToScrub: readonly string[],
): { readonly errorCode?: string; readonly errorMessage?: string } {
  try {
    const parsed: unknown = JSON.parse(body)
    if (!isPlainRecord(parsed)) return {}
    const nested = isPlainRecord(parsed.result) ? parsed.result : null
    const rawCode =
      typeof parsed.errorCode === 'string'
        ? parsed.errorCode
        : typeof parsed.code === 'string'
          ? parsed.code
          : nested && typeof nested.errorCode === 'string'
            ? nested.errorCode
            : undefined
    const rawMsg =
      typeof parsed.errorMessage === 'string'
        ? parsed.errorMessage
        : typeof parsed.reason === 'string'
          ? parsed.reason
          : nested && typeof nested.errorMessage === 'string'
            ? nested.errorMessage
            : undefined
    return {
      ...(rawCode ? { errorCode: redactBrokerSecrets(rawCode, tokensToScrub) } : {}),
      ...(rawMsg ? { errorMessage: redactBrokerSecrets(rawMsg, tokensToScrub) } : {}),
    }
  } catch {
    // best-effort: use HTTP status semantics for non-JSON authentication failures
    return {}
  }
}

async function readSecureTokenFile(
  tokenFile: string,
  tokensToScrub: readonly string[],
): Promise<
  | { readonly ok: true; readonly token: string }
  | { readonly ok: false; readonly reasonCode: string; readonly detail: string }
> {
  const flags = fsConstants.O_RDONLY | (fsConstants.O_NOFOLLOW ?? 0) | (fsConstants.O_NONBLOCK ?? 0)
  let fh: Awaited<ReturnType<typeof open>> | undefined
  try {
    fh = await open(tokenFile, flags)
    const st = await fh.stat()
    if (!st.isFile()) {
      return { ok: false, reasonCode: 'REAUTH_BROKER_TOKEN_FILE_UNSAFE', detail: 'ToolBroker MCP token file must be a regular non-symlink file' }
    }
    if (process.platform !== 'win32' && (st.mode & 0o077) !== 0) {
      return { ok: false, reasonCode: 'REAUTH_BROKER_TOKEN_FILE_INSECURE', detail: 'ToolBroker MCP token file permissions are too open (owner-only 0600/0400 required)' }
    }
    return { ok: true, token: (await fh.readFile('utf8')).trim() }
  } catch (err) {
    const errno = (err as NodeJS.ErrnoException | null)?.code
    if (errno === 'ELOOP' || errno === 'ENOTSUP') {
      return { ok: false, reasonCode: 'REAUTH_BROKER_TOKEN_FILE_UNSAFE', detail: 'ToolBroker MCP token file must be a regular non-symlink file' }
    }
    const msg = redactBrokerSecrets(err instanceof Error ? err.message : String(err), tokensToScrub)
    return { ok: false, reasonCode: 'REAUTH_BROKER_TOKEN_UNREADABLE', detail: `Failed to read ToolBroker MCP token file: ${msg}` }
  } finally {
    if (fh) await fh.close().catch(() => { /* best-effort: preserve the token read result */ })
  }
}

async function executeTokenRenewal(
  cfg: McpToolBrokerConfig,
  brokerErrorCode: string | undefined,
  onRefreshToken: McpToolBrokerRefreshHook | undefined,
): Promise<TokenRenewOutcome> {
  const scrubList = [cfg.mcpToken]
  let candidateToken: string | undefined
  let hookErrorDetail: string | undefined

  if (onRefreshToken) {
    try {
      const hookResult = await onRefreshToken({
        brokerUrl: cfg.brokerUrl,
        ...(cfg.tokenFile ? { tokenFile: cfg.tokenFile } : {}),
        ...(cfg.leaseId ? { leaseId: cfg.leaseId } : {}),
        ...(cfg.turnId ? { turnId: cfg.turnId } : {}),
        statusCode: 401,
        ...(brokerErrorCode ? { errorCode: brokerErrorCode } : {}),
      })
      if (typeof hookResult === 'string' && hookResult.trim().length > 0) {
        candidateToken = hookResult.trim()
      }
    } catch (err) {
      hookErrorDetail = redactBrokerSecrets(err instanceof Error ? err.message : String(err), scrubList)
    }
  }

  if ((!candidateToken || candidateToken === cfg.mcpToken) && cfg.tokenFile) {
    const fileRead = await readSecureTokenFile(cfg.tokenFile, scrubList)
    if (!fileRead.ok) {
      return {
        status: 'failed',
        reasonCode: hookErrorDetail ? 'REAUTH_BROKER_TOKEN_REFRESH_FAILED' : fileRead.reasonCode,
        detail: hookErrorDetail ? `${fileRead.detail}; refresh hook failed: ${hookErrorDetail}` : fileRead.detail,
      }
    }
    candidateToken = fileRead.token
  }

  if (!candidateToken) {
    return hookErrorDetail
      ? {
          status: 'failed',
          reasonCode: 'REAUTH_BROKER_TOKEN_REFRESH_FAILED',
          detail: `ToolBroker MCP token refresh failed: ${hookErrorDetail}`,
        }
      : {
          status: 'unchanged',
          reasonCode: 'REAUTH_BROKER_TOKEN_UNCHANGED',
          detail: 'ToolBroker MCP token could not be refreshed (no token file or refresh result)',
        }
  }
  if (!candidateToken.startsWith('octm1.')) {
    return {
      status: 'failed',
      reasonCode: 'REAUTH_BROKER_TOKEN_INVALID',
      detail: 'Refreshed ToolBroker MCP credential is invalid (expected octm1.*)',
    }
  }
  if (candidateToken === cfg.mcpToken) {
    return {
      status: 'unchanged',
      reasonCode: 'REAUTH_BROKER_TOKEN_UNCHANGED',
      detail: hookErrorDetail
        ? `ToolBroker MCP credential unchanged after failed refresh: ${hookErrorDetail}`
        : 'ToolBroker MCP credential unchanged after reload',
    }
  }
  return { status: 'renewed', token: candidateToken }
}

async function renewTokenSingleFlight(
  cfg: McpToolBrokerConfig,
  brokerErrorCode: string | undefined,
  onRefreshToken: McpToolBrokerRefreshHook | undefined,
): Promise<{ readonly outcome: TokenRenewOutcome; readonly joinedInFlight: boolean }> {
  const flightKey = buildRenewFlightKey(cfg)
  const existing = inFlightTokenRenews.get(flightKey)
  if (existing) {
    return { outcome: await existing, joinedInFlight: true }
  }
  const pending = executeTokenRenewal(cfg, brokerErrorCode, onRefreshToken).finally(() => {
    if (inFlightTokenRenews.get(flightKey) === pending) {
      inFlightTokenRenews.delete(flightKey)
    }
  })
  inFlightTokenRenews.set(flightKey, pending)
  return { outcome: await pending, joinedInFlight: false }
}

async function postBrokerJsonWith401Renew(opts: {
  readonly cfg: McpToolBrokerConfig
  readonly endpoint: 'mcp-execute' | 'spill-read'
  readonly url: string
  readonly body: string
  readonly timeoutMs: number
  readonly onRefreshToken?: McpToolBrokerRefreshHook
  readonly onLog?: (event: McpToolBrokerRenewLogEvent) => void
}): Promise<BrokerPostOutcome> {
  const sendWithToken = (token: string) =>
    postJsonToGateway(opts.url, {
      headers: {
        'Content-Type': 'application/json',
        [MCP_TOKEN_HEADER]: token,
      },
      body: opts.body,
      timeoutMs: opts.timeoutMs,
    })

  const firstRes = await sendWithToken(opts.cfg.mcpToken)
  if (firstRes.statusCode !== 401) {
    return { kind: 'response', res: firstRes, tokensUsed: [opts.cfg.mcpToken] }
  }

  const firstErr = parseBrokerErrorBody(firstRes.body, [opts.cfg.mcpToken])
  const initialCode = firstErr.errorCode ?? 'broker_http_401'
  emitRenewLog(opts.onLog, {
    event: 'broker_401_renew_start',
    brokerUrl: opts.cfg.brokerUrl,
    endpoint: opts.endpoint,
    statusCode: 401,
    errorClass: 'REAUTH',
    reasonCode: 'REAUTH_BROKER_HTTP_401',
    detail: firstErr.errorMessage ?? 'broker_http_401',
  })

  const { outcome, joinedInFlight } = await renewTokenSingleFlight(
    opts.cfg,
    firstErr.errorCode,
    opts.onRefreshToken,
  )
  if (outcome.status !== 'renewed') {
    const safeDetail = redactBrokerSecrets(
      firstErr.errorMessage ? `${outcome.detail} (${firstErr.errorMessage})` : outcome.detail,
      [opts.cfg.mcpToken],
    )
    emitRenewLog(opts.onLog, {
      event: 'broker_401_reauth_failed',
      brokerUrl: opts.cfg.brokerUrl,
      endpoint: opts.endpoint,
      statusCode: 401,
      errorClass: 'REAUTH',
      reasonCode: outcome.reasonCode,
      joinedInFlight,
      detail: safeDetail,
    })
    return {
      kind: 'reauth_failed',
      errorClass: 'REAUTH',
      reasonCode: outcome.reasonCode,
      brokerErrorCode: initialCode,
      detail: safeDetail,
    }
  }

  emitRenewLog(opts.onLog, {
    event: 'broker_401_renew_succeeded',
    brokerUrl: opts.cfg.brokerUrl,
    endpoint: opts.endpoint,
    statusCode: 401,
    errorClass: 'REAUTH',
    reasonCode: 'REAUTH_BROKER_TOKEN_RENEWED',
    joinedInFlight,
  })

  // Strictly at most 1 automatic retry using the newly rotated token.
  const retryRes = await sendWithToken(outcome.token)
  const usedTokens = [opts.cfg.mcpToken, outcome.token]
  if (retryRes.statusCode !== 401) {
    return { kind: 'response', res: retryRes, tokensUsed: usedTokens }
  }

  const retryErr = parseBrokerErrorBody(retryRes.body, usedTokens)
  const retryCode = retryErr.errorCode ?? initialCode
  const safeDetail = redactBrokerSecrets(
    retryErr.errorMessage
      ? `ToolBroker authentication failed (broker_http_401) after token renewal retry: ${retryErr.errorMessage}`
      : 'ToolBroker authentication failed (broker_http_401) after token renewal retry',
    usedTokens,
  )
  emitRenewLog(opts.onLog, {
    event: 'broker_401_reauth_failed',
    brokerUrl: opts.cfg.brokerUrl,
    endpoint: opts.endpoint,
    statusCode: 401,
    errorClass: 'REAUTH',
    reasonCode: 'REAUTH_BROKER_HTTP_401',
    joinedInFlight,
    detail: safeDetail,
  })
  return {
    kind: 'reauth_failed',
    errorClass: 'REAUTH',
    reasonCode: 'REAUTH_BROKER_HTTP_401',
    brokerErrorCode: retryCode,
    detail: safeDetail,
  }
}

export async function executeViaMcpToolBroker(input: {
  readonly toolName: string
  readonly args: unknown
  readonly env: Readonly<Record<string, string | undefined>>
  readonly timeoutMs?: number
  readonly callId?: string
  readonly turnId?: string
  readonly onRefreshToken?: McpToolBrokerRefreshHook
  readonly onLog?: (event: McpToolBrokerRenewLogEvent) => void
}): Promise<McpToolTextResult | null> {
  if (!isMcpBrokerRoutedTool(input.toolName)) return null
  const resolution = await resolveMcpToolBrokerConfigState(input.env)
  if (resolution.state === 'unconfigured') return null
  if (resolution.state === 'misconfigured') {
    const isReauth = resolution.code.startsWith('REAUTH_')
    return {
      content: [{ type: 'text', text: `${input.toolName}: [${resolution.code}] ${resolution.reason}` }],
      isError: true,
      ...(isReauth ? { ocpErrorClass: 'REAUTH' as const, ocpReasonCode: resolution.code } : {}),
    }
  }
  const cfg = resolution.config

  const normalizedArgs = isPlainRecord(input.args) ? input.args : {}
  const clientWaitMs =
    typeof input.timeoutMs === 'number' && Number.isFinite(input.timeoutMs)
      ? Math.max(50, Math.min(600_000, Math.floor(input.timeoutMs)))
      : undefined
  const httpTimeoutMs =
    clientWaitMs !== undefined ? Math.max(5_000, Math.min(660_000, clientWaitMs + 60_000)) : DEFAULT_BROKER_TIMEOUT_MS
  // B09: Keep outer broker hard-kill timeout strictly above oc_bash soft-wait window so
  // kill_on_timeout=false returns status=running cleanly instead of abort-killing the job.
  const brokerDeadlineMs =
    input.toolName === 'oc_bash' && clientWaitMs !== undefined
      ? Math.min(660_000, clientWaitMs + 30_000)
      : clientWaitMs
  const url = `${cfg.brokerUrl}${TOOL_BROKER_LOCAL_PREFIX}/mcp-execute`
  const resolvedTurnId = input.turnId ?? cfg.turnId
  const body = JSON.stringify({
    toolName: input.toolName,
    arguments: normalizedArgs,
    ...(input.callId ? { callId: input.callId } : {}),
    ...(resolvedTurnId ? { turnId: resolvedTurnId } : {}),
    ...(brokerDeadlineMs !== undefined ? { timeoutMs: brokerDeadlineMs } : {}),
  })

  try {
    const postOutcome = await postBrokerJsonWith401Renew({
      cfg,
      endpoint: 'mcp-execute',
      url,
      body,
      timeoutMs: httpTimeoutMs,
      onRefreshToken: input.onRefreshToken,
      onLog: input.onLog,
    })
    if (postOutcome.kind === 'reauth_failed') {
      return {
        content: [
          {
            type: 'text',
            text: `${input.toolName}: [${postOutcome.brokerErrorCode}] [REAUTH:${postOutcome.reasonCode}] ${postOutcome.detail}`,
          },
        ],
        isError: true,
        ocpErrorClass: postOutcome.errorClass,
        ocpReasonCode: postOutcome.reasonCode,
      }
    }
    const res = postOutcome.res
    let parsed: unknown
    try {
      parsed = JSON.parse(res.body)
    } catch {
      // best-effort: return a sanitized protocol error instead of exposing the raw body
      return {
        content: [
          {
            type: 'text',
            text: `${input.toolName}: ToolBroker returned non-JSON HTTP ${res.statusCode}`,
          },
        ],
        isError: true,
      }
    }
    return formatMcpBrokerExecutePayload(input.toolName, parsed)
  } catch (err) {
    return {
      content: [
        {
          type: 'text',
          text: `${input.toolName}: ToolBroker transport failed: ${redactBrokerSecrets(describeDelegateTransportError(err), [cfg.mcpToken])}`,
        },
      ],
      isError: true,
    }
  }
}

export async function readSpilledBlobViaMcpToolBroker(input: {
  readonly blobId: string
  readonly sha256?: string
  readonly offset?: number
  readonly limit?: number
  readonly env: Readonly<Record<string, string | undefined>>
  readonly onRefreshToken?: McpToolBrokerRefreshHook
  readonly onLog?: (event: McpToolBrokerRenewLogEvent) => void
}): Promise<{
  readonly ok: boolean
  readonly data?: Record<string, unknown>
  readonly error?: string
  readonly errorCode?: string
  readonly errorClass?: EngineTerminalErrorClass
  readonly reasonCode?: string
}> {
  const resolution = await resolveMcpToolBrokerConfigState(input.env)
  if (resolution.state === 'unconfigured') return { ok: false, error: 'ToolBroker not configured' }
  if (resolution.state === 'misconfigured') {
    const isReauth = resolution.code.startsWith('REAUTH_')
    return {
      ok: false,
      errorCode: resolution.code,
      ...(isReauth ? { errorClass: 'REAUTH' as const, reasonCode: resolution.code } : {}),
      error: resolution.reason,
    }
  }
  const cfg = resolution.config
  const url = `${cfg.brokerUrl}${TOOL_BROKER_LOCAL_PREFIX}/spill-read`
  const body = JSON.stringify({
    blobId: input.blobId,
    ...(input.sha256 ? { sha256: input.sha256 } : {}),
    ...(input.offset !== undefined ? { offset: input.offset } : {}),
    ...(input.limit !== undefined ? { limit: input.limit } : {}),
  })
  try {
    const postOutcome = await postBrokerJsonWith401Renew({
      cfg,
      endpoint: 'spill-read',
      url,
      body,
      timeoutMs: 30_000,
      onRefreshToken: input.onRefreshToken,
      onLog: input.onLog,
    })
    if (postOutcome.kind === 'reauth_failed') {
      return {
        ok: false,
        errorCode: postOutcome.brokerErrorCode,
        errorClass: postOutcome.errorClass,
        reasonCode: postOutcome.reasonCode,
        error: `[REAUTH:${postOutcome.reasonCode}] ${postOutcome.detail}`,
      }
    }
    const res = postOutcome.res
    const parsed: unknown = JSON.parse(res.body)
    if (res.statusCode === 200 && isPlainRecord(parsed) && parsed.ok === true) {
      return { ok: true, data: parsed }
    }
    const errCode = isPlainRecord(parsed) && typeof parsed.errorCode === 'string' ? parsed.errorCode : undefined
    const errMsg =
      isPlainRecord(parsed) && typeof parsed.errorMessage === 'string'
        ? redactBrokerSecrets(parsed.errorMessage, postOutcome.tokensUsed)
        : `HTTP ${res.statusCode}`
    return { ok: false, ...(errCode ? { errorCode: errCode } : {}), error: errMsg }
  } catch (err) {
    return { ok: false, error: redactBrokerSecrets(describeDelegateTransportError(err), [cfg.mcpToken]) }
  }
}
