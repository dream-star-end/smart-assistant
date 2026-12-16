/**
 * OCP-03 Deterministic 4-Class Engine Terminal Error Classifier (`gateway-engines` L2).
 *
 * Maps engine, relay, remote-lane, and tool-broker errors into the exhaustive
 * `@openclaude/protocol/ocp` `EngineTerminalErrorClass` union:
 *   - `PERMANENT` : deterministic failure; fail closed without blind retry
 *   - `RETRYABLE` : transient upstream/network/rate-limit/cooldown fault; retry with backoff
 *   - `REAUTH`    : expired/revoked/rejected credential or HTTP 401; renew token or re-authenticate
 *   - `RESYNC`    : conversation/launch-fence/lease-epoch/route drift; isolate and resync
 *
 * Zero `'other'` / `'unknown'` black-box bucket: unmatched faults are deterministically
 * assigned an OCP-03 terminal class plus a normalized `UNCLASSIFIED_*` reason code and
 * explicit recommended action.
 *
 * Pure module: zero `process.env`, zero I/O, zero `emptyCatch`, zero `typeEscape`.
 */
import {
  EngineTerminalErrorClassSchema,
  type EngineTerminalErrorClass,
} from '@openclaude/protocol/ocp'

export type { EngineTerminalErrorClass }
export { EngineTerminalErrorClassSchema }

export const OCP_TERMINAL_ERROR_CLASSES = [
  'PERMANENT',
  'RETRYABLE',
  'REAUTH',
  'RESYNC',
] as const satisfies readonly EngineTerminalErrorClass[]

type AssertProtocolClassesCovered = Exclude<
  EngineTerminalErrorClass,
  (typeof OCP_TERMINAL_ERROR_CLASSES)[number]
> extends never
  ? true
  : never
const PROTOCOL_CLASSES_COVERED: AssertProtocolClassesCovered = true
void PROTOCOL_CLASSES_COVERED

const TERMINAL_CLASS_SET: ReadonlySet<string> = new Set(OCP_TERMINAL_ERROR_CLASSES)

export type OcpErrorAction =
  | 'fail_closed'
  | 'retry_with_backoff'
  | 'reauth_and_retry'
  | 'resync_and_relaunch'

export interface StructuredEngineErrorInput {
  readonly message?: string | null
  readonly code?: string | null
  readonly errorCode?: string | null
  readonly statusCode?: number | null
  readonly engine?: string | null
  readonly cause?: unknown
}

export type EngineErrorClassificationInput =
  | string
  | Error
  | StructuredEngineErrorInput
  | null
  | undefined

export interface OcpEngineErrorClassification {
  /** Exhaustive OCP-03 terminal error class (`PERMANENT | RETRYABLE | REAUTH | RESYNC`). */
  readonly errorClass: EngineTerminalErrorClass
  /** Deterministic uppercase reason code; never `'other'`, `'unknown'`, or empty. */
  readonly reasonCode: string
  /** Concrete deterministic recovery/handling action aligned with `errorClass`. */
  readonly recommendedAction: OcpErrorAction
  /** True when matched by an explicit OCP-03 rule; false when normalized via fallback. */
  readonly matched: boolean
  /** Secret-redacted compact error summary for telemetry/diagnostics. */
  readonly summary: string
}

interface NormalizedErrorContext {
  readonly combinedText: string
  readonly rawMessage: string
  readonly explicitCode: string | null
  readonly statusCode: number | null
  readonly engine: string | null
}

interface ClassificationRule {
  readonly errorClass: EngineTerminalErrorClass
  readonly reasonCode: string
  readonly match: (ctx: NormalizedErrorContext) => boolean
}

const FORBIDDEN_REASON_TOKENS = new Set(['', 'OTHER', 'UNKNOWN', 'ERROR', 'ERR', 'FAIL', 'FAILED', 'NONE', 'NULL'])

const NETWORK_AUTH_511_RE = /\b511\b[^\n]{0,40}network authentication required/i
const SECRET_BEARER_RE = /\b(Bearer\s+)[A-Za-z0-9._~+/=-]{6,}/gi
const SECRET_BROKER_TOKEN_RE = /\b(oct[mhk]1\.)[A-Za-z0-9._~+/=-]+/g
const SECRET_GOOGLE_TOKEN_RE = /\b(ya29\.)[A-Za-z0-9._~+/=-]+/g
const SECRET_API_KEY_RE = /\b(sk-(?:ant-|proj-)?|AIza|gh[pousr]_|github_pat_)[A-Za-z0-9._~+/=-]{8,}/g

export function isOcpTerminalErrorClass(value: unknown): value is EngineTerminalErrorClass {
  return typeof value === 'string' && TERMINAL_CLASS_SET.has(value)
}

export function recommendedActionForOcpErrorClass(
  errorClass: EngineTerminalErrorClass,
): OcpErrorAction {
  switch (errorClass) {
    case 'PERMANENT':
      return 'fail_closed'
    case 'RETRYABLE':
      return 'retry_with_backoff'
    case 'REAUTH':
      return 'reauth_and_retry'
    case 'RESYNC':
      return 'resync_and_relaunch'
  }
}

export function sanitizeErrorSummary(raw: string): string {
  const scrubbed = raw
    .replace(SECRET_BROKER_TOKEN_RE, '$1[REDACTED]')
    .replace(SECRET_GOOGLE_TOKEN_RE, '$1[REDACTED]')
    .replace(SECRET_API_KEY_RE, '$1[REDACTED]')
    .replace(SECRET_BEARER_RE, '$1[REDACTED]')
    .replace(/\s+/g, ' ')
    .trim()
  return scrubbed.length <= 240 ? scrubbed : `${scrubbed.slice(0, 237)}...`
}

function asNonEmptyString(value: unknown): string | null {
  if (typeof value !== 'string') return null
  const trimmed = value.trim()
  return trimmed.length > 0 ? trimmed : null
}

function asHttpStatus(value: unknown): number | null {
  if (typeof value !== 'number' || !Number.isInteger(value)) return null
  return value >= 100 && value <= 599 ? value : null
}

function extractErrnoCode(value: unknown): string | null {
  if (!value || typeof value !== 'object') return null
  const rec = value as Record<string, unknown>
  return asNonEmptyString(rec.errorCode) ?? asNonEmptyString(rec.code)
}

function extractStatusCode(value: unknown): number | null {
  if (!value || typeof value !== 'object') return null
  const rec = value as Record<string, unknown>
  return asHttpStatus(rec.statusCode) ?? asHttpStatus(rec.status)
}

function normalizeInput(input: EngineErrorClassificationInput): NormalizedErrorContext {
  if (input === null || input === undefined) {
    return { combinedText: '', rawMessage: '', explicitCode: null, statusCode: null, engine: null }
  }
  if (typeof input === 'string') {
    const rawMessage = input.trim()
    return { combinedText: rawMessage, rawMessage, explicitCode: null, statusCode: null, engine: null }
  }
  if (input instanceof Error) {
    const cause = (input as Error & { cause?: unknown }).cause
    const causeMsg = cause instanceof Error ? cause.message : asNonEmptyString(cause)
    const explicitCode = extractErrnoCode(input) ?? extractErrnoCode(cause)
    const statusCode = extractStatusCode(input) ?? extractStatusCode(cause)
    const parts = [explicitCode, input.message, causeMsg].filter((p): p is string => Boolean(p && p.trim()))
    return {
      combinedText: parts.join(' '),
      rawMessage: input.message.trim() || causeMsg || explicitCode || '',
      explicitCode,
      statusCode,
      engine: null,
    }
  }
  const explicitCode =
    asNonEmptyString(input.errorCode) ??
    asNonEmptyString(input.code) ??
    extractErrnoCode(input.cause)
  const statusCode = asHttpStatus(input.statusCode) ?? extractStatusCode(input.cause)
  const msg = asNonEmptyString(input.message) ?? ''
  const causeMsg =
    input.cause instanceof Error ? input.cause.message.trim() : (asNonEmptyString(input.cause) ?? '')
  const parts = [explicitCode, msg, causeMsg].filter((p): p is string => Boolean(p && p.trim()))
  return {
    combinedText: parts.join(' '),
    rawMessage: msg || causeMsg || explicitCode || (statusCode !== null ? `HTTP ${statusCode}` : ''),
    explicitCode,
    statusCode,
    engine: asNonEmptyString(input.engine),
  }
}

function hasText(ctx: NormalizedErrorContext, pattern: RegExp): boolean {
  return pattern.test(ctx.combinedText)
}

function isExactStatusOrPhrase(ctx: NormalizedErrorContext, code: number, phraseRe: RegExp): boolean {
  return ctx.statusCode === code || ctx.combinedText.trim() === String(code) || phraseRe.test(ctx.combinedText)
}

const CLASSIFICATION_RULES: readonly ClassificationRule[] = [
  // 1. RESYNC — conversation/launch/lease/route drift requiring state isolation & resync.
  {
    errorClass: 'RESYNC',
    reasonCode: 'RESYNC_CONVERSATION_MISMATCH',
    match: (c) => hasText(c, /\bANTIGRAVITY_CONVERSATION_MISMATCH\b|\bconversation[_ -]?mismatch\b/i),
  },
  {
    errorClass: 'RESYNC',
    reasonCode: 'RESYNC_START_OBSERVATION_FAILED',
    match: (c) =>
      hasText(c, /\bANTIGRAVITY_START_OBSERVATION_FAILED\b|\btimeout waiting for cascade to start running\b/i),
  },
  {
    errorClass: 'RESYNC',
    reasonCode: 'RESYNC_UNVERIFIED_EXECUTION_BOUNDARY',
    match: (c) => hasText(c, /\bANTIGRAVITY_UNVERIFIED_RESULT\b/i),
  },
  {
    errorClass: 'RESYNC',
    reasonCode: 'RESYNC_LEASE_EPOCH_STALE',
    match: (c) =>
      hasText(
        c,
        /\b(?:LEASE_EPOCH_MISMATCH|STALE_LEASE_EPOCH|FENCING_TOKEN_MISMATCH|TOOL_BROKER_GATEWAY_PORT_REBOUND|TOOL_BROKER_ATTEMPT_INACTIVE)\b/i,
      ),
  },
  {
    errorClass: 'RESYNC',
    reasonCode: 'RESYNC_REMOTE_FENCE_MISMATCH',
    match: (c) =>
      hasText(
        c,
        /\b(?:REMOTE_OBSERVATION_SESSION_CHANGED|REMOTE_TOOL_SCOPE_MISMATCH|REMOTE_TOOL_COMPLETION_MISMATCH|REMOTE_LAUNCH_FENCE_MISMATCH|SESSION_ID_MISMATCH)\b/i,
      ),
  },
  {
    errorClass: 'RESYNC',
    reasonCode: 'RESYNC_STALE_CONVERSATION',
    match: (c) =>
      hasText(c, /\bSTALE_RESUME_ID\b|no conversation found with session id/i),
  },
  {
    errorClass: 'RESYNC',
    reasonCode: 'RESYNC_MODEL_CONFIG_CHANGED',
    match: (c) =>
      hasText(c, /\bMODEL_CONFIG_CHANGED_RETRY_TURN\b|model configuration changed,\s*please (?:retry in a new turn|resend)/i),
  },
  {
    errorClass: 'RESYNC',
    reasonCode: 'RESYNC_RELAY_ROUTE_EXPIRED',
    match: (c) => hasText(c, /\bANTIGRAVITY_ROUTE_(?:EXPIRED|IDLE)\b/i),
  },

  // 2. REAUTH — 401, broker auth failure, expired/revoked tokens, invalid API credentials.
  // Ordered before 5xx/upstream so "401 Unauthorized from upstream" never lands in RETRYABLE.
  {
    errorClass: 'REAUTH',
    reasonCode: 'REAUTH_BROKER_HTTP_401',
    match: (c) => hasText(c, /\bbroker_http_401\b/i),
  },
  {
    errorClass: 'REAUTH',
    reasonCode: 'REAUTH_BROKER_TOKEN_EXPIRED',
    match: (c) => hasText(c, /\bTOOL_BROKER_TURN_TOKEN_EXPIRED\b/i),
  },
  {
    errorClass: 'REAUTH',
    reasonCode: 'REAUTH_BROKER_TOKEN_REVOKED',
    match: (c) => hasText(c, /\bTOOL_BROKER_TURN_TOKEN_REVOKED\b/i),
  },
  {
    errorClass: 'REAUTH',
    reasonCode: 'REAUTH_BROKER_TOKEN_INVALID',
    match: (c) =>
      hasText(c, /\bTOOL_BROKER_TURN_TOKEN_(?:INVALID|SIGNATURE_INVALID)\b/i),
  },
  {
    errorClass: 'REAUTH',
    reasonCode: 'REAUTH_TOKEN_EXPIRED',
    match: (c) =>
      hasText(
        c,
        /\bANTIGRAVITY_CREDENTIAL_EXPIRED\b|oauth2:\s*token expired|refresh token is not set|\b(?:token|jwt|credential|session|login)[\s_-]+expired\b/i,
      ),
  },
  {
    errorClass: 'REAUTH',
    reasonCode: 'REAUTH_CREDENTIALS_REQUIRED',
    match: (c) =>
      !NETWORK_AUTH_511_RE.test(c.combinedText) &&
      hasText(
        c,
        /\b(?:ANTIGRAVITY_AUTH_REQUIRED|AUTH_ERROR|CC_AUTH_ERROR|CC_ACCOUNT_VERIFICATION_REQUIRED)\b|Authentication required|Waiting for authentication|authentication failed(?: or timed out)?|invalid (?:x-)?api[_ -]?key|API key not valid|please run \/login/i,
      ),
  },
  {
    errorClass: 'REAUTH',
    reasonCode: 'REAUTH_UNAUTHORIZED',
    match: (c) =>
      !NETWORK_AUTH_511_RE.test(c.combinedText) &&
      (c.statusCode === 401 ||
        hasText(c, /\b401\b|\bUNAUTHORI[SZ]ED\b|\bUNAUTHENTICATED\b/i)),
  },

  // 3. PERMANENT — deterministic security denials, disallowed items, invalid schema/400, budget/model failures.
  {
    errorClass: 'PERMANENT',
    reasonCode: 'PERMANENT_REMOTE_DISALLOWED_ITEM',
    match: (c) => hasText(c, /\bREMOTE_DISALLOWED_ITEM\b|\bdisallowedItem\b/i),
  },
  {
    errorClass: 'PERMANENT',
    reasonCode: 'PERMANENT_REMOTE_SECURITY_FENCE',
    match: (c) =>
      hasText(
        c,
        /\b(?:REMOTE_OBSERVATION_BYPASS_FORBIDDEN|REMOTE_TOOL_ALIAS_NOT_ALLOWED|REMOTE_TOOL_ARGS_HASH_MISMATCH|REMOTE_TOOL_CONCURRENT_OR_REPLAYED_CLAIM|REMOTE_OBSERVATION_REJECTED)\b/i,
      ),
  },
  {
    errorClass: 'PERMANENT',
    reasonCode: 'PERMANENT_POLICY_DENIED',
    match: (c) =>
      isExactStatusOrPhrase(
        c,
        403,
        /\b(?:ACTION_POLICY_DENIED|POLICY_DENIED|TOOL_BROKER_POLICY_DENIED|TOOL_BROKER_LOOPBACK_ONLY|ANTIGRAVITY_TOOL_DENIED|PERMISSION_DENIED)\b|\bpolicy[\s_-]+den(?:y|ied)\b|\bpermission[\s_-]+denied\b|\bauto-denied\b|(?:http|status|api error|error|code|broker_http_)\s*[:=_]?\s*403\b|\b403\s+(?:forbidden|denied|policy)\b/i,
      ),
  },
  {
    errorClass: 'PERMANENT',
    reasonCode: 'PERMANENT_INVALID_SCHEMA',
    match: (c) =>
      hasText(
        c,
        /\b(?:INVALID_SCHEMA|SCHEMA_VALIDATION_FAILED|INVALID_JSON|INVALID_BODY|BAD_BODY|TOOL_NAME_REQUIRED|BLOB_ID_REQUIRED)\b|\binvalid[\s_-]+schema\b|\bschema[\s_-]+(?:invalid|mismatch|error|validation)\b|\bmalformed\s+(?:json|payload|request|schema)\b/i,
      ),
  },
  {
    errorClass: 'PERMANENT',
    reasonCode: 'PERMANENT_PAYLOAD_TOO_LARGE',
    match: (c) =>
      c.statusCode === 413 ||
      hasText(
        c,
        /\b(?:PROMPT_TOO_LONG|ANTIGRAVITY_PROMPT_TOO_LARGE|BODY_FIELD_TOO_LARGE|PAYLOAD_TOO_LARGE|BOX_CONTEXT_TOO_LARGE)\b|\bprompt is too long\b|context window (?:was )?(?:exceeded|too long)/i,
      ),
  },
  {
    errorClass: 'PERMANENT',
    reasonCode: 'PERMANENT_BUDGET_EXHAUSTED',
    match: (c) =>
      isExactStatusOrPhrase(
        c,
        402,
        /\b(?:INSUFFICIENT_CREDITS|ANTIGRAVITY_BUDGET_EXHAUSTED)\b|(?:http|status|api error|error|code|broker_http_)\s*[:=_]?\s*402\b|\b402\s+(?:payment|credit|budget|insufficient)\b/i,
      ),
  },
  {
    errorClass: 'PERMANENT',
    reasonCode: 'PERMANENT_MODEL_AUTHORITY_MISMATCH',
    match: (c) =>
      hasText(c, /model authority mismatch|\bDELEGATE_MODEL_FAMILY_NOT_ALLOWED\b/i),
  },
  {
    errorClass: 'PERMANENT',
    reasonCode: 'PERMANENT_MODEL_UNAVAILABLE',
    match: (c) =>
      hasText(
        c,
        /\b(?:MODEL_NOT_FOUND|MODEL_NOT_AVAILABLE|MOONSHOT_NOT_CONFIGURED|BOX_EGRESS_NOT_CONFIGURED)\b/i,
      ),
  },
  {
    errorClass: 'PERMANENT',
    reasonCode: 'PERMANENT_BAD_REQUEST_400',
    match: (c) =>
      isExactStatusOrPhrase(
        c,
        400,
        /(?:(?:http|status|api error|error|code|broker_http_)\s*[:=_]?\s*400\b|\b400\s+(?:bad[\s_-]?request|invalid[\s_-]?(?:request|argument|input|body|schema)|unprocessable)\b|\bbad[\s_-]?request\b|\binvalid[\s_-]?request(?:[\s_-]?error)?\b|\bANTIGRAVITY_ROUTE_(?:INVALID|REQUIRED)\b)/i,
      ),
  },
  {
    errorClass: 'PERMANENT',
    reasonCode: 'PERMANENT_CANCELLED',
    match: (c) =>
      hasText(c, /\b(?:TOOL_CALL_CANCELLED|USER_CANCELLED)\b|Antigravity turn cancelled/i),
  },

  // 4. RETRYABLE — 429/quota cooldown, capacity, timeout, network reset, 5xx & transient engine faults.
  {
    errorClass: 'RETRYABLE',
    reasonCode: 'RETRYABLE_QUOTA_COOLDOWN',
    match: (c) =>
      hasText(c, /\bRESOURCE_EXHAUSTED\b|\bquota[\s_-]*(?:cooldown|exceeded|limit)\b|\bcooldown\b/i),
  },
  {
    errorClass: 'RETRYABLE',
    reasonCode: 'RETRYABLE_RATE_LIMITED',
    match: (c) =>
      c.statusCode === 429 ||
      hasText(c, /\b429\b|\bRATE_LIMITED\b|\brate[\s_-]?limit(?:ed)?\b|\btoo many requests\b/i),
  },
  {
    errorClass: 'RETRYABLE',
    reasonCode: 'RETRYABLE_UPSTREAM_CAPACITY',
    match: (c) =>
      c.statusCode === 529 ||
      hasText(
        c,
        /\b529\b|\b(?:BOX_CAPACITY_HELD|ACCOUNT_POOL_BUSY|ACCOUNT_POOL_UNAVAILABLE)\b|\bat capacity\b|\boverloaded\b|\bmodel.{0,20}busy\b|spikes?\s+in\s+demand/i,
      ),
  },
  {
    errorClass: 'RETRYABLE',
    reasonCode: 'RETRYABLE_TIMEOUT',
    match: (c) =>
      c.statusCode === 504 ||
      c.statusCode === 408 ||
      hasText(
        c,
        /\b(?:ETIMEDOUT|ESOCKETTIMEDOUT|UPSTREAM_TIMEOUT|ANTIGRAVITY_EXIT_TIMEOUT|UND_ERR_(?:HEADERS|BODY|CONNECT)_TIMEOUT)\b|\b504\b|gateway time-?out|\b(?:request|response|upstream|read|headers?|body|connect(?:ion)?|socket|stream)\s+timed?\s*out\b|\bdeadline exceeded\b/i,
      ),
  },
  {
    errorClass: 'RETRYABLE',
    reasonCode: 'RETRYABLE_NETWORK_TRANSPORT',
    match: (c) =>
      hasText(
        c,
        /\b(?:ECONNRESET|ECONNREFUSED|ECONNABORTED|EPIPE|ENOTFOUND|EAI_AGAIN|ENETUNREACH|EHOSTUNREACH|ERR_SOCKET_CLOSED|UND_ERR_SOCKET|NETWORK_ERROR)\b|\bsocket hang up\b|\bfetch failed\b|\bconnection\s+(?:reset|closed|dropped|refused|aborted|terminated)\b|\bbroker_http_0\b/i,
      ),
  },
  {
    errorClass: 'RETRYABLE',
    reasonCode: 'RETRYABLE_UPSTREAM_5XX',
    match: (c) =>
      (c.statusCode !== null && c.statusCode >= 500 && c.statusCode <= 599) ||
      hasText(
        c,
        /\b(?:500|502|503|511|5\d{2})\b|\bUPSTREAM_FAILED\b|\bANTIGRAVITY_ROUTE_PROXY_UPSTREAM_FAILED\b|\bbroker_http_5\d{2}\b|\b(?:bad gateway|service unavailable|internal server error)\b/i,
      ),
  },
  {
    errorClass: 'RETRYABLE',
    reasonCode: 'RETRYABLE_TRANSIENT_ENGINE_STEP',
    match: (c) =>
      hasText(
        c,
        /\b(?:ANTIGRAVITY_ERROR_STEP|ANTIGRAVITY_EMPTY_RUN|ANTIGRAVITY_DELIVERY_FAILED|ANTIGRAVITY_SWARM_DEADLOCKED)\b|run ended with no output|Antigravity turn interrupted by system/i,
      ),
  },
]

function normalizeTokenSegment(raw: string): string | null {
  const cleaned = raw
    .trim()
    .toUpperCase()
    .replace(/[^A-Z0-9]+/g, '_')
    .replace(/^_+|_+$/g, '')
    .slice(0, 48)
  if (!cleaned || FORBIDDEN_REASON_TOKENS.has(cleaned)) return null
  return cleaned
}

function extractPrefixedCode(rawMessage: string): string | null {
  const match = /^([A-Za-z][A-Za-z0-9_.-]{2,48})\s*:/.exec(rawMessage.trim())
  return match ? normalizeTokenSegment(match[1]!) : null
}

function buildUnclassifiedFallback(ctx: NormalizedErrorContext): OcpEngineErrorClassification {
  const errorClass: EngineTerminalErrorClass =
    ctx.statusCode !== null && (ctx.statusCode === 408 || ctx.statusCode === 429 || ctx.statusCode >= 500)
      ? 'RETRYABLE'
      : 'PERMANENT'
  const explicitToken = ctx.explicitCode ? normalizeTokenSegment(ctx.explicitCode) : null
  const prefixToken = extractPrefixedCode(ctx.rawMessage)
  const engineToken = ctx.engine ? normalizeTokenSegment(ctx.engine) : null

  let reasonCode: string
  if (explicitToken) {
    reasonCode = `UNCLASSIFIED_CODE_${explicitToken}`
  } else if (prefixToken) {
    reasonCode = `UNCLASSIFIED_CODE_${prefixToken}`
  } else if (ctx.statusCode !== null) {
    reasonCode = `UNCLASSIFIED_HTTP_${ctx.statusCode}`
  } else if (engineToken) {
    reasonCode = `UNCLASSIFIED_ENGINE_${engineToken}`
  } else if (ctx.rawMessage.length === 0) {
    reasonCode = 'UNCLASSIFIED_EMPTY_ERROR'
  } else {
    reasonCode = 'UNCLASSIFIED_TERMINAL_FAULT'
  }

  return {
    errorClass,
    reasonCode,
    recommendedAction: recommendedActionForOcpErrorClass(errorClass),
    matched: false,
    summary: sanitizeErrorSummary(ctx.rawMessage || reasonCode),
  }
}

/**
 * Classify any engine/lane/broker failure into an exhaustive OCP-03 terminal class
 * (`PERMANENT | RETRYABLE | REAUTH | RESYNC`) with a deterministic reason code and action.
 * Never returns `'other'` or `'unknown'`.
 */
export function classifyEngineError(
  input: EngineErrorClassificationInput,
): OcpEngineErrorClassification {
  const ctx = normalizeInput(input)
  if (ctx.combinedText.length > 0 || ctx.statusCode !== null) {
    for (const rule of CLASSIFICATION_RULES) {
      if (rule.match(ctx)) {
        return {
          errorClass: rule.errorClass,
          reasonCode: rule.reasonCode,
          recommendedAction: recommendedActionForOcpErrorClass(rule.errorClass),
          matched: true,
          summary: sanitizeErrorSummary(ctx.rawMessage || rule.reasonCode),
        }
      }
    }
  }
  return buildUnclassifiedFallback(ctx)
}
