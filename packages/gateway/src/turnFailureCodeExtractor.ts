/**
 * Deterministic, privacy-safe failure code extractor for durable turn dispatch
 * (`turn_dispatch_inbox.user_failure_code`, OCV5-933).
 *
 * Guarantees:
 *   1. Preserves canonical user-visible parameterized codes from `@openclaude/protocol`
 *      (`IDLE_RECOVERY_PENDING:<n>`, `ATTACHMENT_TOTAL_EXCEEDED:<bytes>`).
 *   2. Enforces a closed finite enum (`ALLOWED_TURN_FAILURE_CODES`) on both write
 *      (`extractTurnFailureCode`) and read (`sanitizeStoredTurnFailureCode`) paths —
 *      never passing through unknown suffixes even when prefixed like `API_*`.
 *   3. Maps unknown crash error text to `'ENGINE_ERROR'` on write and filters legacy
 *      dirty stored strings to `undefined` on read.
 */
import { readdir, readFile } from 'node:fs/promises'
import { join } from 'node:path'
import { canonicalUserFailureCode } from '@openclaude/protocol'
import { paths } from '@openclaude/storage'

export const NORMALIZED_TURN_FAILURE_CODE_RE = /^[A-Z][A-Z0-9_]{2,63}$/

export const ALLOWED_TURN_FAILURE_CODES: ReadonlySet<string> = new Set<string>(
  `
  ENGINE_ERROR RUNNER_CRASHED SERVICE_RESTART SINK_STAGE_FAILED AUTOMATIC_RETRY_EXHAUSTED
  REMOTE_LEASE_EXPIRED REMOTE_LEASE_REVOKED REMOTE_BILLING_PENDING REMOTE_RECEIPT_CONFLICT
  REMOTE_DISALLOWED_ITEM REMOTE_CATALOG_DRIFT_ON_LANE SYSTEM_INTERRUPT
  LIVENESS_TIMEOUT IDLE_TIMEOUT API_TIMEOUT UPSTREAM_TIMEOUT INSUFFICIENT_CREDITS
  RATE_LIMITED UPSTREAM_401 UPSTREAM_403 UPSTREAM_429 UPSTREAM_5XX
  UPSTREAM_FAILED UPSTREAM_ERROR NETWORK_ERROR MODEL_CAPACITY CONTEXT_TOO_LONG
  REQUEST_TOO_LARGE BAD_REQUEST STALE_RESUME_ID CODEX_ERROR INTERNAL_ERROR
  AUTH_ERROR PLATFORM_CREDENTIAL_EXPIRED BOX_CAPACITY_HELD SESSION_PERSIST_UNAVAILABLE SESSION_DELETED
  PROJECT_CONTEXT_UNAVAILABLE DURABLE_DISPATCH_UNAVAILABLE STOPPED USER_CANCELLED MODEL_AUTHORITY_EXPIRED
  MODEL_AUTHORITY_UNAVAILABLE MODEL_CATALOG_UNAVAILABLE MODEL_CONFIG_CHANGED_RETRY_TURN MODEL_NOT_AVAILABLE UNRESOLVED_AGENT_MODEL
  UNAUTHORIZED_MODEL ADMISSION_RESTART_UNEXECUTED NO_RESPONSE PHANTOM_TURN TURN_LIMIT
  UNAUTHORIZED FORBIDDEN MAINTENANCE CONN_KICKED CONTAINER_OUTDATED
  ERR_CONTAINER ERR_CONTAINER_TIMEOUT ERR_INTERNAL ERR_FRAME_TOO_BIG BAD_JSON
  BAD_SEQUENCE UNKNOWN_CONTROL ANTIGRAVITY_MODEL_NOT_ALLOWED ANTIGRAVITY_BUDGET_EXHAUSTED ANTIGRAVITY_ROUTE_EXPIRED
  ANTIGRAVITY_ROUTE_BUSY ANTIGRAVITY_AUX_ROUTE_BUSY ANTIGRAVITY_MODEL_COOLING_DOWN ANTIGRAVITY_MODEL_RETIRED ANTIGRAVITY_AUTH_REQUIRED
  ANTIGRAVITY_AUTH_UNAVAILABLE ANTIGRAVITY_CREDENTIAL_EXPIRED ANTIGRAVITY_UPSTREAM_UNAVAILABLE ANTIGRAVITY_PRICING_UNAVAILABLE ANTIGRAVITY_METERING_UNAVAILABLE
  ANTIGRAVITY_AUTHORITY_UNAVAILABLE ANTIGRAVITY_NOT_CONFIGURED ANTIGRAVITY_EMPTY_RUN ANTIGRAVITY_SWARM_DEADLOCKED ANTIGRAVITY_START_OBSERVATION_FAILED
  REMOTE_NODE_PROFILE_CAPACITY_EXHAUSTED REMOTE_LANE_CAPACITY_EXHAUSTED REMOTE_NODE_MEMORY_EXHAUSTED REMOTE_NODE_TASKS_EXHAUSTED
  `
    .trim()
    .split(/\s+/),
)

const PATTERN_RULES: ReadonlyArray<{ readonly re: RegExp; readonly code: string }> = [
  { re: /\bREMOTE_LEASE_EXPIRED\b/i, code: 'REMOTE_LEASE_EXPIRED' },
  { re: /\bREMOTE_LEASE_REVOKED\b/i, code: 'REMOTE_LEASE_REVOKED' },
  { re: /\bREMOTE_BILLING_PENDING\b/i, code: 'REMOTE_BILLING_PENDING' },
  { re: /\bREMOTE_RECEIPT_CONFLICT\b/i, code: 'REMOTE_RECEIPT_CONFLICT' },
  { re: /\bREMOTE_DISALLOWED_ITEM\b/i, code: 'REMOTE_DISALLOWED_ITEM' },
  { re: /\bREMOTE_CATALOG_DRIFT_ON_LANE\b/i, code: 'REMOTE_CATALOG_DRIFT_ON_LANE' },
  { re: /\bSYSTEM_INTERRUPT\b/i, code: 'SYSTEM_INTERRUPT' },
  { re: /\bDISPATCH_NOT_ACCEPTED\b/i, code: 'DURABLE_DISPATCH_UNAVAILABLE' },
  { re: /\bANTIGRAVITY_MODEL_NOT_ALLOWED\b/i, code: 'ANTIGRAVITY_MODEL_NOT_ALLOWED' },
  { re: /\bANTIGRAVITY_BUDGET_EXHAUSTED\b/i, code: 'ANTIGRAVITY_BUDGET_EXHAUSTED' },
  { re: /\bANTIGRAVITY_ROUTE_EXPIRED\b/i, code: 'ANTIGRAVITY_ROUTE_EXPIRED' },
  { re: /\bANTIGRAVITY_MODEL_COOLING_DOWN\b/i, code: 'ANTIGRAVITY_MODEL_COOLING_DOWN' },
  { re: /\bANTIGRAVITY_MODEL_RETIRED\b/i, code: 'ANTIGRAVITY_MODEL_RETIRED' },
  { re: /\bANTIGRAVITY_AUTH_REQUIRED\b/i, code: 'ANTIGRAVITY_AUTH_REQUIRED' },
  { re: /\bANTIGRAVITY_AUTH_UNAVAILABLE\b/i, code: 'ANTIGRAVITY_AUTH_UNAVAILABLE' },
  { re: /\bANTIGRAVITY_CREDENTIAL_EXPIRED\b/i, code: 'ANTIGRAVITY_CREDENTIAL_EXPIRED' },
  { re: /\bANTIGRAVITY_PRICING_UNAVAILABLE\b/i, code: 'ANTIGRAVITY_PRICING_UNAVAILABLE' },
  { re: /\bANTIGRAVITY_EMPTY_RUN\b/i, code: 'ANTIGRAVITY_EMPTY_RUN' },
  { re: /\bANTIGRAVITY_SWARM_DEADLOCKED\b/i, code: 'ANTIGRAVITY_SWARM_DEADLOCKED' },
  {
    re: /\bREMOTE_NODE_PROFILE_CAPACITY_EXHAUSTED\b/i,
    code: 'REMOTE_NODE_PROFILE_CAPACITY_EXHAUSTED',
  },
  { re: /\bREMOTE_LANE_CAPACITY_EXHAUSTED\b/i, code: 'REMOTE_LANE_CAPACITY_EXHAUSTED' },
  { re: /\bREMOTE_NODE_MEMORY_EXHAUSTED\b/i, code: 'REMOTE_NODE_MEMORY_EXHAUSTED' },
  { re: /\bREMOTE_NODE_TASKS_EXHAUSTED\b/i, code: 'REMOTE_NODE_TASKS_EXHAUSTED' },
  {
    re: /\bMODEL_CONFIG_CHANGED_RETRY_TURN\b|\b409\b[^\n]{0,120}model configuration changed,\s*please (?:retry in a new turn|resend)\b/i,
    code: 'MODEL_CONFIG_CHANGED_RETRY_TURN',
  },
  {
    re: /\bAUTOMATIC_RETRY_EXHAUSTED\b|automat(?:ic)?\s+retr(?:y|ies)\s+exhausted|max(?:imum)?\s+retries\s+(?:exceeded|exhausted)|transient[_\s-]circuit[_\s-]open|重试耗尽|自动重试已达上限/i,
    code: 'AUTOMATIC_RETRY_EXHAUSTED',
  },
  { re: /\bSERVICE_RESTART\b|服务重启中断/i, code: 'SERVICE_RESTART' },
  { re: /\bLIVENESS_TIMEOUT\b|liveness\s+timeout/i, code: 'LIVENESS_TIMEOUT' },
  { re: /\bIDLE_TIMEOUT\b|idle\s+timeout/i, code: 'IDLE_TIMEOUT' },
  {
    re: /\b(?:API_TIMEOUT|ETIMEDOUT|ESOCKETTIMEDOUT|ECONNRESET|UND_ERR_HEADERS_TIMEOUT|UND_ERR_CONNECT_TIMEOUT|UND_ERR_BODY_TIMEOUT|DEADLINE_EXCEEDED)\b|\b(?:AbortError|TimeoutError)\b|request\s+timed?\s*out|headers\s+timeout|upstream\s+timeout|\btimed\s+out\b|\bHTTP\s+504\b|\bstatus(?:\s*code)?[\s:=]+504\b/i,
    code: 'API_TIMEOUT',
  },
  {
    re: /\b(?:ERR_INSUFFICIENT_CREDITS|INSUFFICIENT_CREDITS)\b|\bHTTP\s+402\b|\bstatus(?:\s*code)?[\s:=]+402\b/i,
    code: 'INSUFFICIENT_CREDITS',
  },
  {
    re: /\b(?:UPSTREAM_429|RATE_LIMITED|RESOURCE_EXHAUSTED|rate_limit_error|too_many_requests)\b|too\s+many\s+requests|\bHTTP\s+429\b|\bstatus(?:\s*code)?[\s:=]+429\b/i,
    code: 'UPSTREAM_429',
  },
  {
    re: /\b(?:UPSTREAM_401|UNAUTHENTICATED|authentication_error|invalid_api_key)\b|\bHTTP\s+401\b|\bstatus(?:\s*code)?[\s:=]+401\b/i,
    code: 'UPSTREAM_401',
  },
  {
    re: /\b(?:UPSTREAM_403|PERMISSION_DENIED|MODEL_NOT_ALLOWED)\b|\bHTTP\s+403\b|\bstatus(?:\s*code)?[\s:=]+403\b|\b403\s+Forbidden\b/i,
    code: 'UPSTREAM_403',
  },
  {
    re: /\b(?:UPSTREAM_5XX|ANTIGRAVITY_UPSTREAM_UNAVAILABLE|overloaded_error|bad_gateway|service_unavailable|internal_server_error|server_error)\b|\bHTTP\s+50[023]\b|\bstatus(?:\s*code)?[\s:=]+50[023]\b|\b50[023]\s+(?:Internal\s+Server\s+Error|Bad\s+Gateway|Service\s+Unavailable)\b/i,
    code: 'UPSTREAM_5XX',
  },
  {
    re: /\b(?:CONTEXT_TOO_LONG|PROMPT_TOO_LONG|context_length_exceeded)\b|maximum\s+context\s+length|\bHTTP\s+413\b/i,
    code: 'CONTEXT_TOO_LONG',
  },
  { re: /\bSTALE_RESUME_ID\b/i, code: 'STALE_RESUME_ID' },
  {
    re: /\bcodex(?:\s+app-server|\s+worker|\s+cli|\s+remote|\s+turn)?\s+(?:error|failed|crashed|exited)\b|\bCODEX_ERROR\b/i,
    code: 'CODEX_ERROR',
  },
  { re: /\bSINK_STAGE_FAILED\b/i, code: 'SINK_STAGE_FAILED' },
  {
    re: /\b(?:RUNNER_CRASHED|RUNNER_ERROR|RUNNER_INTERRUPTED|TURN_SUBMIT_FAILED|SIGKILL|SIGSEGV|SIGABRT|OOM_KILLED)\b|out\s+of\s+memory|worker\s+crashed/i,
    code: 'RUNNER_CRASHED',
  },
]

function classifyHttpStatus(status: unknown): string | undefined {
  if (typeof status !== 'number' || !Number.isInteger(status)) return undefined
  if (status === 401) return 'UPSTREAM_401'
  if (status === 402) return 'INSUFFICIENT_CREDITS'
  if (status === 403) return 'UPSTREAM_403'
  if (status === 408 || status === 504) return 'API_TIMEOUT'
  if (status === 413) return 'CONTEXT_TOO_LONG'
  if (status === 429) return 'UPSTREAM_429'
  if (status >= 500 && status <= 599) return 'UPSTREAM_5XX'
  return undefined
}

function matchClosedEnumOrCanonical(candidate: string, allowCaseInsensitive = false): string | undefined {
  const trimmed = candidate.trim()
  if (!trimmed) return undefined
  const canonical = canonicalUserFailureCode(trimmed)
  if (canonical) return canonical
  if (ALLOWED_TURN_FAILURE_CODES.has(trimmed)) return trimmed
  if (allowCaseInsensitive) {
    const upper = trimmed.toUpperCase()
    return ALLOWED_TURN_FAILURE_CODES.has(upper) ? upper : undefined
  }
  return undefined
}

function scanTextForCode(raw: string, allowCaseInsensitive = false): string | undefined {
  const capped = raw.slice(0, 4096)
  const direct = matchClosedEnumOrCanonical(capped, allowCaseInsensitive)
  if (direct) return direct
  for (const rule of PATTERN_RULES) {
    if (rule.re.test(capped) && ALLOWED_TURN_FAILURE_CODES.has(rule.code)) {
      return rule.code
    }
  }
  return undefined
}

export interface ExtractTurnFailureCodeOptions {
  /**
   * When settling a `crashed` outcome, return a non-null fallback enum
   * (`ENGINE_ERROR` / `RUNNER_CRASHED`) if no finer code matched so
   * `turn_dispatch_inbox.user_failure_code` never stays `NULL`.
   */
  fallbackForCrash?: boolean
}

const UNKNOWN_PREFIXED_TOKEN_RE =
  /\b(?:ANTIGRAVITY|CODEX|CLAUDE|GEMINI|GROK|CURSOR|KIMI|QWEN|GLM|MINIMAX|UPSTREAM|API|DISPATCH|TURN|SANDBOX|CONTAINER|SERVICE|RUNNER|ENGINE|SINK|LIVENESS|IDLE|AUTOMATIC|CONTEXT|STALE|INSUFFICIENT|RATE)_[A-Z0-9_]{2,64}\b/

const CODE_FIELD_KEYS = ['userFailureCode', 'failureCode', 'errorCode', 'code'] as const
const MESSAGE_FIELD_KEYS = ['message', 'errorDetail', 'detail', 'reason'] as const
const STATUS_FIELD_KEYS = ['status', 'statusCode', 'httpStatus'] as const
const NESTED_ERROR_KEYS = ['error', 'cause'] as const

function scanRecordStringFields(
  rec: Record<string, unknown>,
  keys: readonly string[],
  allowCaseInsensitive: boolean,
  noteSignal: (text: string) => void,
): string | undefined {
  for (const key of keys) {
    const v = rec[key]
    if (typeof v !== 'string' || v.trim() === '') continue
    noteSignal(v)
    const matched = scanTextForCode(v, allowCaseInsensitive)
    if (matched) return matched
  }
  return undefined
}

function scanRecordStatusFields(
  rec: Record<string, unknown>,
  onSignal: () => void,
): string | undefined {
  for (const key of STATUS_FIELD_KEYS) {
    const fromStatus = classifyHttpStatus(rec[key])
    if (fromStatus) {
      onSignal()
      return fromStatus
    }
  }
  return undefined
}

function scanRecordDirectFields(
  rec: Record<string, unknown>,
  noteSignal: (text: string) => void,
  onSignal: () => void,
): string | undefined {
  return (
    scanRecordStringFields(rec, CODE_FIELD_KEYS, true, noteSignal) ??
    scanRecordStringFields(rec, MESSAGE_FIELD_KEYS, false, noteSignal) ??
    scanRecordStatusFields(rec, onSignal)
  )
}

export function extractTurnFailureCode(
  input: unknown,
  opts?: ExtractTurnFailureCodeOptions,
): string | undefined {
  const seen = new Set<unknown>()
  let sawNonEmptySignal = false
  let sawUnknownPrefixedToken = false

  const noteSignal = (text: string): void => {
    const trimmed = text.trim()
    if (!trimmed) return
    sawNonEmptySignal = true
    if (UNKNOWN_PREFIXED_TOKEN_RE.test(trimmed)) {
      sawUnknownPrefixedToken = true
    }
  }
  const markSignal = (): void => {
    sawNonEmptySignal = true
  }

  const visit = (value: unknown, depth: number): string | undefined => {
    if (value == null || depth > 4) return undefined
    if (typeof value === 'string') {
      noteSignal(value)
      return scanTextForCode(value)
    }
    if (typeof value === 'number') return classifyHttpStatus(value)
    if (typeof value !== 'object' || seen.has(value)) return undefined
    seen.add(value)

    const rec = value as Record<string, unknown>
    const direct = scanRecordDirectFields(rec, noteSignal, markSignal)
    if (direct) return direct
    for (const key of NESTED_ERROR_KEYS) {
      if (!(key in rec)) continue
      const nested = visit(rec[key], depth + 1)
      if (nested) return nested
    }
    return undefined
  }

  const matched = sanitizeStoredTurnFailureCode(visit(input, 0))
  if (matched) return matched
  if (opts?.fallbackForCrash) {
    return sawNonEmptySignal ? 'ENGINE_ERROR' : 'RUNNER_CRASHED'
  }
  if (sawUnknownPrefixedToken) {
    return 'ENGINE_ERROR'
  }
  return undefined
}

/** Validate a stored `user_failure_code` column value before exposing it on control responses. */
export function sanitizeStoredTurnFailureCode(raw: string | null | undefined): string | undefined {
  if (typeof raw !== 'string') return undefined
  const trimmed = raw.trim()
  if (!trimmed) return undefined
  const canonical = canonicalUserFailureCode(trimmed)
  if (canonical) return canonical
  return ALLOWED_TURN_FAILURE_CODES.has(trimmed) ? trimmed : undefined
}

/**
 * Inspect `v3-master-retry.d/*.json` before `ackDurable` deletes the staged tape
 * entry so `resolveInboxTerminalAck(dispatchId, attemptNo, 'crashed')` backfills
 * the exact normalized `user_failure_code` even when invoked without inline error args.
 */
export async function readStagedDispatchFailureCode(
  dispatchId: string,
  attemptNo: number,
  retryDir = join(paths.home, 'v3-master-retry.d'),
): Promise<string | undefined> {
  let names: string[]
  try {
    names = await readdir(retryDir)
  } catch {
    return undefined
  }
  const jsonFiles = names.filter((n) => n.endsWith('.json') && !n.includes('.tmp-')).sort()
  for (let i = jsonFiles.length - 1; i >= 0; i -= 1) {
    try {
      const raw = await readFile(join(retryDir, jsonFiles[i]!), 'utf8')
      const parsed = JSON.parse(raw) as {
        payload?: {
          dispatchId?: unknown
          attemptNo?: unknown
          status?: unknown
          errorCode?: unknown
          errorDetail?: unknown
        }
      }
      const p = parsed?.payload
      if (!p || p.dispatchId !== dispatchId || p.attemptNo !== attemptNo) continue
      return extractTurnFailureCode(
        { errorCode: p.errorCode, errorDetail: p.errorDetail },
        { fallbackForCrash: p.status === 'crashed' },
      )
    } catch (err) {
      // Concurrent drain/rename race is harmless; keep scanning remaining staged entries.
      void err
    }
  }
  return undefined
}
