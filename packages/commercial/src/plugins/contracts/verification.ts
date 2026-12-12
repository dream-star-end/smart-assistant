/**
 * `verified` = 管理员使用隔离账号做过真实功能验收；`declarative_verified` = AI 仅对
 * 完整声明、编译产物与安全决定做过自动验证，真实凭据有效性在用户 bind 时由 identity
 * probe 强制验证。两者都可签发执行契约，但审计语义不能混写。
 */
export function isAcceptedFunctionalVerificationState(state: string): boolean {
  return state === 'verified' || state === 'declarative_verified'
}

/** Same fail-closed rule for discovery and approval under locks. */
export function hasTrustedConnectorReview(
  security: string | null,
  functional: string | null,
  revokedAt: unknown,
): boolean {
  return security === 'security_approved' &&
    isAcceptedFunctionalVerificationState(functional ?? '') && revokedAt === null
}

export type ConnectorSpecErrorCode =
  // 编译期
  | 'SPEC_SCHEMA_INVALID'
  | 'AUTH_SCHEMA_INVALID'
  | 'AUTH_MODE_MISMATCH'
  | 'ORIGIN_MODE_MISMATCH'
  | 'BAD_ORIGIN'
  | 'AUDIENCE_MISSING'
  | 'BAD_PATH_TEMPLATE'
  | 'BAD_PATH_PLACEHOLDER'
  | 'IDENTITY_INVALID'
  | 'RESERVED_HEADER'
  | 'BAD_PLACEMENT'
  | 'BUILTIN_NOT_ALLOWED'
  | 'BUILTIN_PLATFORM_ONLY'
  | 'PIPELINE_INVALID'
  | 'PIPELINE_CYCLE'
  | 'SLOT_UNKNOWN'
  | 'SLOT_AUDIENCE_MISMATCH'
  | 'SLOT_MODE_MISMATCH'
  | 'EFFECT_OVERRIDE_FORBIDDEN'
  | 'SECURITY_DECISION_INVALID'
  | 'EXEC_CONTRACT_INVALID'
  | 'DUPLICATE_ACTION_ID'
  | 'UNKNOWN_DECISION_ACTION'
  | 'UNKNOWN_AUXILIARY'
  | 'UNSAFE_SCHEMA'
  | 'POLLUTION_KEY'
  | 'SPEC_ID_MISMATCH'
  // 审核状态机 / 载入即验
  | 'VERSION_NOT_FOUND'
  | 'NOT_DRAFT'
  | 'REVIEWER_IS_AUTHOR'
  | 'REVIEWER_NOT_ADMIN'
  | 'WRONG_ARTIFACT_KIND'
  | 'ARTIFACT_HASH_MISMATCH'
  | 'SPEC_HASH_MISMATCH'
  | 'CAS_CONFLICT'
  | 'INVALID_STATE'
  | 'CONTRACT_MISSING'
  | 'NOT_SECURITY_APPROVED'
  | 'NOT_FUNCTIONALLY_VERIFIED'
  | 'EXEC_REVOKED'
  | 'POLICY_STALE'
  | 'PLATFORM_OAUTH_FORBIDDEN'
  | 'SIGNATURE_INVALID'
  | 'HASH_MISMATCH'
  | 'INTERNAL'

export class ConnectorSpecError extends Error {
  readonly code: ConnectorSpecErrorCode
  constructor(code: ConnectorSpecErrorCode, message?: string) {
    super(message ?? code)
    this.name = 'ConnectorSpecError'
    this.code = code
  }
}
