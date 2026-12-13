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

export const SYSTEM_HELP_BOOTSTRAP_FIELD = '__oc_system_help_bootstrap'
/** Always strip, including malformed/non-bridge frames. The return value is not verified identity. */
export function takeSystemHelpBootstrap(frame: unknown): string | undefined {
  if (!frame || typeof frame !== 'object' || Array.isArray(frame)) return undefined
  const fields = frame as Record<string, unknown>
  const value = fields[SYSTEM_HELP_BOOTSTRAP_FIELD]
  Reflect.deleteProperty(fields, SYSTEM_HELP_BOOTSTRAP_FIELD)
  return typeof value === 'string' && value.length > 0 && value.length <= 4096 ? value : undefined
}
