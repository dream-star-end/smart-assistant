import type { ClassifiedErrorCode } from '../execEnv/errorClassify.js'

/** Codex 用量触顶词族 —— 同时供 PATTERNS(rate_limited) 与 runner 轮内换号重试判定共用。 */
const CODEX_USAGE_LIMIT_TEXT_RE =
  /(?:hit your usage limit|usage[_ ]?limit(?:[_ ]?(?:reached|exceeded))?)/i

function normalizeCodexErrorTag(raw: string): string {
  return raw.trim().replace(/[-_\s]+/g, '').toLowerCase()
}

function isModelNotFoundCodexTag(value: unknown): boolean {
  return typeof value === 'string' && normalizeCodexErrorTag(value) === 'modelnotfound'
}

function isUsageLimitCodexTag(value: unknown): boolean {
  if (typeof value !== 'string') return false
  const tag = normalizeCodexErrorTag(value)
  return tag === 'usagelimitexceeded' || tag === 'usagelimitreached'
}

function matchCodexErrorTag(
  value: unknown,
): Exclude<ClassifiedErrorCode, 'unknown'> | undefined {
  if (isModelNotFoundCodexTag(value)) return 'model_not_available'
  if (isUsageLimitCodexTag(value)) return 'rate_limited'
  return undefined
}

/**
 * Structured classification for Codex `turn.error.codexErrorInfo`.
 * Only maps high-certainty deterministic variants (`modelNotFound`, `usageLimitExceeded` /
 * `usage_limit_reached`), leaving ambiguous/transient tags (`other`, `httpConnectionFailed`, etc.)
 * to fall back to text matching or unclassified handling.
 */
export function classifyCodexErrorInfo(
  codexErrorInfo: unknown,
): Exclude<ClassifiedErrorCode, 'unknown'> | undefined {
  if (codexErrorInfo == null) return undefined
  const direct = matchCodexErrorTag(codexErrorInfo)
  if (direct) return direct
  if (typeof codexErrorInfo !== 'object' || Array.isArray(codexErrorInfo)) return undefined
  const record = codexErrorInfo as Record<string, unknown>
  for (const [key, value] of Object.entries(record)) {
    if (value === undefined || value === false) continue
    const matched = matchCodexErrorTag(key)
    if (matched) return matched
  }
  return (
    matchCodexErrorTag(record.type) ??
    matchCodexErrorTag(record.kind) ??
    matchCodexErrorTag(record.code)
  )
}

/**
 * Detect Codex account usage-limit exhaustion (`usageLimitExceeded` / `usage_limit_reached` /
 * `"You’ve hit your usage limit..."`). Used by `CodexAppServerRunner` to decide whether to wait
 * briefly for host-side `auth.json` rotation and recycle once.
 */
export function isCodexUsageLimitError(
  errMsg: string | undefined,
  codexErrorInfo?: unknown,
): boolean {
  const fromInfo = classifyCodexErrorInfo(codexErrorInfo)
  if (fromInfo === 'rate_limited') return true
  if (fromInfo !== undefined) return false
  return typeof errMsg === 'string' && CODEX_USAGE_LIMIT_TEXT_RE.test(errMsg)
}
