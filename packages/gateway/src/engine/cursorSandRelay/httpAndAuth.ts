import { spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { equalWireBytes } from '../../transportIntegrity.js'
import type { IncomingMessage, ServerResponse } from 'node:http'
import {
  CURSOR_SESSION_TOKEN_PATTERN,
  TRACE_ID_HEADER,
  cursorSessionTokenExpiryMs,
} from '@openclaude/protocol'
import { requestFailureCode } from '../../contracts/engineRequestFailure.js'
import { createLogger } from '../../logger.js'
import { isCursorSandBoxError } from '../cursorSandBox.js'
import {
  CURSOR_SAND_NON_RETRYABLE_SUFFIX,
  CURSOR_SAND_UPSTREAM_STALLED,
  CURSOR_SAND_UPSTREAM_TERMINATED,
  type CursorSandServeResult,
  type TerminalSession,
  cursorSandPromptTooLongMessage,
  isCursorSandOverflow,
  safeRaw,
} from '../relayTerminalClassifier.js'
import {
  type AnthropicMessagesBody,
  type JsonObject,
  PASSTHROUGH_FORWARDED_HEADERS,
  type RelayAuthCache,
  type RelayCredentialKind,
  type RelayPassthrough,
  emitSse,
  formatPublicCode,
  initialStreamState,
  isSandRoutableModel,
} from './typesAndProto.js'

const log = createLogger({ module: 'cursorSandRelay' })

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
  const result = spawnSync('/usr/bin/sudo', ['-n', '/bin/cat', credentialPath], {
    encoding: null,
    maxBuffer: 4096,
    env: { PATH: '/usr/bin:/bin' },
    stdio: ['ignore', 'pipe', 'ignore'],
  })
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
    return typeof json.exp === 'number' && Number.isFinite(json.exp) ? json.exp * 1000 : fallback
  } catch {
    return fallback
  }
}

export async function resolveRelayAccessToken(args: {
  readApiKey: () => Buffer
  credentialKind: RelayCredentialKind
  upstreamBaseUrl: string
  fetchImpl: typeof fetch
  now: () => number
  authCache: RelayAuthCache | null
  signal?: AbortSignal
}): Promise<{ accessToken: string; authCache: RelayAuthCache }> {
  const key = args.readApiKey()
  try {
    const fingerprint = createHash('sha256').update(key).digest('hex')
    const now = args.now()
    if (
      args.authCache &&
      args.authCache.fingerprint === fingerprint &&
      args.authCache.expiresAt > now + 60_000
    ) {
      return { accessToken: args.authCache.accessToken, authCache: args.authCache }
    }
    if (args.credentialKind === 'session') {
      // The slot already holds the account session accessToken. There is
      // no exchange step; expiry is enforced here and fails loud instead
      // of silently degrading to another credential.
      const sessionToken = key.toString('utf8').trim()
      if (!CURSOR_SESSION_TOKEN_PATTERN.test(sessionToken)) {
        throw new Error('CURSOR_SAND_SESSION_TOKEN_MALFORMED')
      }
      const expiresAt = cursorSessionTokenExpiryMs(sessionToken)
      if (expiresAt === null) throw new Error('CURSOR_SAND_SESSION_TOKEN_MALFORMED')
      if (expiresAt <= now + 60_000) throw new Error('CURSOR_SAND_SESSION_EXPIRED')
      const nextCache: RelayAuthCache = { fingerprint, accessToken: sessionToken, expiresAt }
      return { accessToken: sessionToken, authCache: nextCache }
    }
    const response = await args.fetchImpl(`${args.upstreamBaseUrl}/auth/exchange_user_api_key`, {
      method: 'POST',
      headers: {
        authorization: `Bearer ${key.toString('utf8')}`,
        'content-type': 'application/json',
      },
      body: '{}',
      signal: args.signal,
    })
    if (!response.ok) throw new Error(`CURSOR_SAND_AUTH_HTTP_${response.status}`)
    const auth = (await response.json()) as JsonObject
    const accessToken =
      typeof auth.accessToken === 'string'
        ? auth.accessToken
        : typeof auth.access_token === 'string'
          ? auth.access_token
          : null
    if (!accessToken) throw new Error('CURSOR_SAND_AUTH_TOKEN_MISSING')
    const nextCache: RelayAuthCache = {
      fingerprint,
      accessToken,
      expiresAt: decodeJwtExpiry(accessToken, now + 5 * 60_000),
    }
    return { accessToken, authCache: nextCache }
  } finally {
    key.fill(0)
  }
}

export function routeMatchesToken(pathname: string, routeToken: string): boolean {
  const prefix = `/route/${routeToken}`
  if (!pathname.startsWith('/route/')) return false
  const got = pathname.slice('/route/'.length).split('/')[0] ?? ''
  const a = Buffer.from(got)
  const b = Buffer.from(routeToken)
  const tokenMatches = a.length === b.length && equalWireBytes(a, b)
  return (
    tokenMatches &&
    (pathname === `${prefix}/v1/messages` || pathname === `${prefix}/v1/messages/count_tokens`)
  )
}

export async function readBoundedHttpBody(
  req: IncomingMessage,
  maxBodyBytes: number,
): Promise<Buffer> {
  const chunks: Buffer[] = []
  let total = 0
  for await (const chunk of req) {
    const bytes = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)
    total += bytes.length
    if (total > maxBodyBytes) throw new Error('CURSOR_SAND_BODY_TOO_LARGE')
    chunks.push(bytes)
  }
  return Buffer.concat(chunks, total)
}

export async function handleRelayTopLevelError(
  res: ServerResponse,
  error: unknown,
  upstreamLabel: string,
  traceFields: { traceId?: string },
): Promise<void> {
  const raw = error instanceof Error ? error.message : String(error)
  // Stall / socket-termination diagnostics are already normalised by
  // consumeFrames; anything else is a relay-internal fault. Both are
  // surfaced verbatim so CCB's result text (and thus the gateway error
  // classifier) sees a stable code instead of a generic sentence.
  const known = raw === CURSOR_SAND_UPSTREAM_STALLED || raw === CURSOR_SAND_UPSTREAM_TERMINATED
  const message = known
    ? `${upstreamLabel} inference failed: ${formatPublicCode(upstreamLabel, raw)} (upstream produced no frames; try a smaller step)`
    : `${upstreamLabel} inference failed`
  log.warn('cursor sand relay request failed', {
    error: raw,
    code: known ? raw : 'relay_error',
    ...traceFields,
  })
  if (!res.headersSent) {
    res.statusCode = known ? 504 : 502
    res.setHeader('content-type', 'application/json')
    if (known) res.setHeader('x-should-retry', 'false')
    res.end(JSON.stringify({ type: 'error', error: { type: 'api_error', message } }))
  } else if (!res.destroyed && !res.writableEnded) {
    await emitSse(res, 'error', { type: 'error', error: { type: 'api_error', message } })
    res.end()
  }
}

/**
 * Forward a non-Sand model request to the gateway's internal Anthropic
 * proxy verbatim (streaming or not).
 */
export async function passthroughAnthropicMessages(args: {
  onConfigChanged: () => void
  body: AnthropicMessagesBody
  raw: Buffer
  incoming: IncomingMessage['headers']
  res: ServerResponse
  signal: AbortSignal
  passthrough: RelayPassthrough | null
  fetchImpl: typeof fetch
  traceId: string | undefined
  traceFields: { traceId?: string }
}): Promise<void> {
  const { body, raw, incoming, res, signal, passthrough, fetchImpl, traceId, traceFields } = args
  if (!passthrough) {
    res.statusCode = 400
    res.setHeader('content-type', 'application/json')
    res.end(
      JSON.stringify({
        type: 'error',
        error: {
          type: 'invalid_request_error',
          message: `model ${String(body.model)} is not a Cursor Sand route and no passthrough proxy is configured`,
        },
      }),
    )
    return
  }
  log.info('cursor sand relay passthrough', {
    model: String(body.model),
    stream: body.stream !== false,
    ...traceFields,
  })
  const headers: Record<string, string> = {
    'content-type': 'application/json',
    'anthropic-version': '2023-06-01',
    authorization: `Bearer ${passthrough.authToken}`,
    'x-api-key': passthrough.authToken,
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
  if (traceId) headers[TRACE_ID_HEADER] = traceId
  const upstream = await fetchImpl(`${passthrough.baseUrl}/v1/messages`, {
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
      if (requestFailureCode(snippet) === 'model_config_changed_retry_turn') {
        args.onConfigChanged()
      }
    }
  } finally {
    reader.releaseLock()
    res.end()
  }
}

export async function dispatchRelayHttpRequest(args: {
  onConfigChanged: () => void
  req: IncomingMessage
  res: ServerResponse
  routeToken: string
  maxBodyBytes: number
  activeRequests: Set<AbortController>
  passthrough: RelayPassthrough | null
  fetchImpl: typeof fetch
  traceId: string | undefined
  traceFields: { traceId?: string }
  onPassthroughAttempt: () => void
  onSandMessages: (
    body: AnthropicMessagesBody,
    res: ServerResponse,
    signal: AbortSignal,
  ) => Promise<void>
}): Promise<void> {
  const { req, res, routeToken, maxBodyBytes, activeRequests } = args
  const url = new URL(req.url ?? '/', 'http://127.0.0.1')
  if (req.method !== 'POST' || !routeMatchesToken(url.pathname, routeToken)) {
    res.statusCode = 404
    res.end('not found')
    return
  }
  const raw = await readBoundedHttpBody(req, maxBodyBytes)
  let body: AnthropicMessagesBody
  try {
    body = JSON.parse(raw.toString('utf8')) as AnthropicMessagesBody
  } catch {
    res.statusCode = 400
    res.setHeader('content-type', 'application/json')
    res.end(
      JSON.stringify({
        type: 'error',
        error: { type: 'invalid_request_error', message: 'invalid JSON body' },
      }),
    )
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
  activeRequests.add(controller)
  const abort = (): void => controller.abort()
  req.once('aborted', abort)
  res.once('close', abort)
  try {
    if (!isSandRoutableModel(body.model)) {
      args.onPassthroughAttempt()
      await passthroughAnthropicMessages({
        onConfigChanged: args.onConfigChanged,
        body,
        raw,
        incoming: req.headers,
        res,
        signal: controller.signal,
        passthrough: args.passthrough,
        fetchImpl: args.fetchImpl,
        traceId: args.traceId,
        traceFields: args.traceFields,
      })
      return
    }
    await args.onSandMessages(body, res, controller.signal)
  } finally {
    req.off('aborted', abort)
    res.off('close', abort)
    activeRequests.delete(controller)
  }
}

export async function handleOpenInferenceFailure(args: {
  error: unknown
  res: ServerResponse
  terminal: TerminalSession
  credentialKind: RelayCredentialKind
  upstreamLabel: string
  traceFields: { traceId?: string }
}): Promise<CursorSandServeResult> {
  const { error, res, terminal, credentialKind, upstreamLabel, traceFields } = args
  const message = error instanceof Error ? error.message : ''
  if (isCursorSandBoxError(message)) {
    await terminal.notifyCatch(initialStreamState(), message)
    res.statusCode = 400
    res.setHeader('content-type', 'application/json')
    res.setHeader('x-should-retry', 'false')
    res.end(
      JSON.stringify({
        type: 'error',
        error: {
          type: 'invalid_request_error',
          message: `${message}${CURSOR_SAND_NON_RETRYABLE_SUFFIX}`,
        },
      }),
    )
    return { kind: 'rejected', status: 400, reason: message, written: true }
  }
  if (/^CURSOR_SAND_(?:SESSION|AUTH)_/.test(message)) {
    log.warn('cursor sand credential rejected', {
      code: message,
      credentialKind,
      ...traceFields,
    })
    await terminal.notifyCatch(initialStreamState(), message)
    res.statusCode = 401
    res.setHeader('content-type', 'application/json')
    res.end(
      JSON.stringify({
        type: 'error',
        error: {
          type: 'authentication_error',
          message: `${upstreamLabel} credential rejected: ${formatPublicCode(upstreamLabel, message)}`,
        },
      }),
    )
    return { kind: 'rejected', status: 401, reason: message, written: true }
  }
  await terminal.notifyCatch(initialStreamState(), error)
  throw error
}

export async function handleUpstreamHttpError(args: {
  upstream: Response
  upstreamModel: string
  res: ServerResponse
  terminal: TerminalSession
  upstreamLabel: string
  traceFields: { traceId?: string }
}): Promise<CursorSandServeResult> {
  const { upstream, upstreamModel, res, terminal, upstreamLabel, traceFields } = args
  const bodyText = await upstream.text().then(
    (text) => text.slice(0, 2000),
    () => '',
  )
  log.warn('cursor sand upstream http error', {
    status: upstream.status,
    body: safeRaw(bodyText),
    upstreamModel,
    ...traceFields,
  })
  const overflow = isCursorSandOverflow({ status: upstream.status, text: bodyText })
  const reason = overflow ? 'CURSOR_SAND_PROMPT_TOO_LONG' : `CURSOR_SAND_HTTP_${upstream.status}`
  await terminal.notifyCatch(initialStreamState(), reason)
  res.statusCode = overflow ? 413 : upstream.status || 502
  res.setHeader('content-type', 'application/json')
  const message = overflow
    ? cursorSandPromptTooLongMessage(
        `${upstreamLabel} HTTP ${upstream.status}${bodyText ? ` ${bodyText}` : ''}`,
      )
    : `${upstreamLabel} HTTP ${upstream.status}`
  res.end(
    JSON.stringify({
      type: 'error',
      error: { type: overflow ? 'invalid_request_error' : 'api_error', message },
    }),
  )
  return { kind: 'rejected', status: res.statusCode, reason, written: true }
}
