import type { SystemActionState } from './systemActions.js'

/** Dedicated opaque help sidecar; independent of model and dispatch envelope versions. */
export const SYSTEM_HELP_CAPABILITY = 'system-help-relay-v1'
export const SYSTEM_HELP_CAPABILITY_V2 = 'system-help-relay-v2'
export const SYSTEM_HELP_V2_FEATURES = Object.freeze([
  'lookup-by-key',
  'cursor-hmac-v2',
  'structured-errors-v2',
] as const)
export type SystemHelpV2Feature = (typeof SYSTEM_HELP_V2_FEATURES)[number]

export interface SystemHelpCapabilities {
  readonly protocolVersion: 1 | 2
  readonly capabilities: readonly string[]
  readonly features?: readonly string[]
}

export type SystemHelpLookupResult =
  | {
      found: true
      proposalId: string
      state: SystemActionState
      safeCode: string
      updatedAt: number
    }
  | {
      found: false
      safeCode: 'NOT_FOUND'
    }

export const SYSTEM_HELP_SAFE_ERROR_CODES = Object.freeze([
  'INVALID_INPUT',
  'FORBIDDEN',
  'NOT_FOUND',
  'CONFLICT',
  'CONFIRMATION_REQUIRED',
  'UNAVAILABLE',
  'RECONCILIATION_REQUIRED',
  'CLIENT_UPGRADE_REQUIRED',
  'INVALID_CONTEXT',
  'CONTEXT_EXPIRED',
  'EXPIRED',
  'INVALID_PROOF',
  'AUTHORIZATION_REVOKED',
  'SCOPE_INVALIDATED',
  'EPOCH_MISMATCH',
  'UPSTREAM_V2_UNSUPPORTED',
  'UPSTREAM_REJECTED',
  'UNAUTHORIZED',
  'METHOD_NOT_ALLOWED',
  'EXECUTOR_LOST',
  'EXECUTOR_CRASHED_UNCOMMITTED',
  'REAUTH_PROOF_REQUIRED',
] as const)
export type SystemHelpSafeErrorCode = (typeof SYSTEM_HELP_SAFE_ERROR_CODES)[number]

const SYSTEM_HELP_SAFE_ERROR_CODE_SET: ReadonlySet<string> = new Set(SYSTEM_HELP_SAFE_ERROR_CODES)

export type SystemHelpSafeHttpStatus = 400 | 403 | 404 | 409 | 501 | 503

export interface SystemHelpSafeErrorTemplate {
  readonly httpStatus: SystemHelpSafeHttpStatus
  readonly message: string
}

const SYSTEM_HELP_SAFE_ERROR_TEMPLATES: Readonly<
  Record<SystemHelpSafeErrorCode, SystemHelpSafeErrorTemplate>
> = Object.freeze({
  INVALID_INPUT: { httpStatus: 400, message: '无效的系统帮助请求参数。' },
  METHOD_NOT_ALLOWED: { httpStatus: 400, message: '系统帮助请求方法不受支持。' },
  FORBIDDEN: { httpStatus: 403, message: '当前身份无权执行该系统操作。' },
  CONFIRMATION_REQUIRED: {
    httpStatus: 403,
    message: '该操作属于中/高风险，需要用户确认，请改用 prepare 生成确认卡。',
  },
  CLIENT_UPGRADE_REQUIRED: {
    httpStatus: 403,
    message: '当前客户端版本过低，暂不支持该操作，请升级后重试。',
  },
  INVALID_CONTEXT: { httpStatus: 403, message: '当前回合的系统帮助凭证无效或已失效，请重新发起。' },
  CONTEXT_EXPIRED: { httpStatus: 403, message: '当前回合的系统帮助凭证已过期，请重新发起。' },
  AUTHORIZATION_REVOKED: { httpStatus: 403, message: '当前操作授权已被撤销，请重新确认权限。' },
  SCOPE_INVALIDATED: { httpStatus: 403, message: '当前会话授权范围已失效，请重新读取状态。' },
  EPOCH_MISMATCH: { httpStatus: 403, message: '当前权限状态已变更，请重新读取状态后再试。' },
  UNAUTHORIZED: { httpStatus: 403, message: '当前请求未通过身份核验，请稍后重试。' },
  REAUTH_PROOF_REQUIRED: { httpStatus: 403, message: '请在本机完成身份重验证后再确认。' },
  NOT_FOUND: { httpStatus: 404, message: '未找到对应的系统操作或提议记录。' },
  CONFLICT: { httpStatus: 409, message: '请求参数或当前资源状态冲突，请重新查看后操作。' },
  EXPIRED: { httpStatus: 409, message: '该操作提议已过期，请重新生成提议。' },
  INVALID_PROOF: { httpStatus: 409, message: '操作校验凭据不匹配，请重新查看状态。' },
  RECONCILIATION_REQUIRED: {
    httpStatus: 409,
    message: '存在待核对的执行结果，严禁盲目重试，请用 result --request-id 或在界面核对。',
  },
  EXECUTOR_LOST: {
    httpStatus: 409,
    message: '执行状态待核对，严禁盲目重试，请先核对最新结果。',
  },
  EXECUTOR_CRASHED_UNCOMMITTED: {
    httpStatus: 409,
    message: '原执行进程异常退出且未提交，本次操作未生效。',
  },
  UPSTREAM_V2_UNSUPPORTED: {
    httpStatus: 501,
    message: '上游暂不支持 V2 协议能力，无法执行该查询或游标请求。',
  },
  UNAVAILABLE: { httpStatus: 503, message: '系统操作暂不可用；若为写操作请先核对状态。' },
  UPSTREAM_REJECTED: {
    httpStatus: 503,
    message: '系统帮助未完成；可重新读取状态或核对当前结果。',
  },
})

export function isSystemHelpSafeErrorCode(value: unknown): value is SystemHelpSafeErrorCode {
  return typeof value === 'string' && SYSTEM_HELP_SAFE_ERROR_CODE_SET.has(value)
}

export function getSystemHelpSafeErrorTemplate(
  code: SystemHelpSafeErrorCode,
): SystemHelpSafeErrorTemplate {
  return SYSTEM_HELP_SAFE_ERROR_TEMPLATES[code]
}

export interface SystemHelpInvalidField {
  readonly path: string
  readonly hint: string
}

export const SYSTEM_HELP_MAX_INVALID_FIELDS = 8
const SYSTEM_HELP_MAX_INVALID_FIELD_PATH_LEN = 80
const SYSTEM_HELP_MAX_INVALID_FIELD_HINT_LEN = 120
const SAFE_INVALID_FIELD_PATH_RE = /^[A-Za-z0-9_.$*\[\]()-]+$/
const UNSAFE_INVALID_FIELD_HINT_PATTERNS: readonly RegExp[] = [
  /[\x00-\x1f\x7f]/,
  /\b(?:https?|postgres(?:ql)?|mysql|redis|mongodb|file|ftp|ws|wss):\/\//i,
  /\b(?:SELECT|INSERT|UPDATE|DELETE|DROP|UNION|ALTER)\b[\s\S]*\b(?:FROM|INTO|TABLE|WHERE|SET)\b/i,
  /(?:^|\s)at\s+\S+:\d+/,
  /(?:^|\s)(?:\/(?:app|home|var|etc|usr|tmp|opt|root|proc|sys)\/|[A-Za-z]:\\)/,
  /\bBearer\s+\S+/i,
  /\b(?:sk|pk|ghp|gho|ghu|ghs|glpat|xox[baprs])-[A-Za-z0-9_-]{8,}/i,
  /-----BEGIN\s+[A-Z ]+-----/,
  /\b(?:password_hash|private_key|api_key=|access_token=|secret=)/i,
  /\b[0-9a-f]{32,}\b/i,
  /[A-Za-z0-9+/_-]{48,}/,
]

/**
 * Sanitize structured 400 INVALID_INPUT field hints so neither user-supplied raw values
 * nor internal SQL/stack/path/URL/secret strings can cross the system-help boundary.
 */
export function sanitizeSystemHelpInvalidFields(raw: unknown): SystemHelpInvalidField[] {
  if (!Array.isArray(raw)) return []
  const out: SystemHelpInvalidField[] = []
  const seen = new Set<string>()
  for (const item of raw) {
    if (out.length >= SYSTEM_HELP_MAX_INVALID_FIELDS) break
    if (!item || typeof item !== 'object' || Array.isArray(item)) continue
    const record = item as { path?: unknown; hint?: unknown }
    if (typeof record.path !== 'string' || typeof record.hint !== 'string') continue
    const trimmedPath = record.path.trim()
    const path = trimmedPath.length === 0 ? '(root)' : trimmedPath
    if (path.length > SYSTEM_HELP_MAX_INVALID_FIELD_PATH_LEN || !SAFE_INVALID_FIELD_PATH_RE.test(path)) {
      continue
    }
    const normalizedHint = record.hint.replace(/[\r\n\t]+/g, ' ').replace(/\s{2,}/g, ' ').trim()
    if (!normalizedHint) continue
    if (UNSAFE_INVALID_FIELD_HINT_PATTERNS.some((pattern) => pattern.test(normalizedHint))) {
      continue
    }
    const hint =
      normalizedHint.length > SYSTEM_HELP_MAX_INVALID_FIELD_HINT_LEN
        ? normalizedHint.slice(0, SYSTEM_HELP_MAX_INVALID_FIELD_HINT_LEN - 1) + '…'
        : normalizedHint
    const dedupeKey = `${path}\0${hint}`
    if (seen.has(dedupeKey)) continue
    seen.add(dedupeKey)
    out.push({ path, hint })
  }
  return out
}

export function formatSystemHelpInvalidFieldsHint(
  fields: readonly SystemHelpInvalidField[],
): string {
  if (fields.length === 0) return ''
  return fields.map((field) => `${field.path}: ${field.hint}`).join('; ')
}

export const SYSTEM_HELP_BOOTSTRAP_FIELD = '__oc_system_help_bootstrap'
/** Always strip, including malformed/non-bridge frames. The return value is not verified identity. */
export function takeSystemHelpBootstrap(frame: unknown): string | undefined {
  if (!frame || typeof frame !== 'object' || Array.isArray(frame)) return undefined
  const fields = frame as Record<string, unknown>
  const value = fields[SYSTEM_HELP_BOOTSTRAP_FIELD]
  Reflect.deleteProperty(fields, SYSTEM_HELP_BOOTSTRAP_FIELD)
  return typeof value === 'string' && value.length > 0 && value.length <= 4096 ? value : undefined
}
