// Time and failure classification are shared by request preparation and the account owner.
/** token 过期时间与当前时间差小于此值 → 应 refresh。5 分钟。 */
export const DEFAULT_REFRESH_SKEW_MS = 5 * 60 * 1000

export type RefreshErrorCode =
  | 'account_not_found'
  | 'no_refresh_token'
  | 'http_error'
  | 'network_transient'
  | 'bad_response'
  | 'persist_error'

export class RefreshError extends Error {
  readonly code: RefreshErrorCode
  readonly status?: number
  constructor(
    code: RefreshErrorCode,
    message: string,
    opts?: { status?: number; cause?: unknown },
  ) {
    super(message, opts)
    this.name = 'RefreshError'
    this.code = code
    this.status = opts?.status
  }
}

/**
 * 纯判断:token 是否应刷新。
 *
 * - `expiresAt === null` → 视为永不过期(refresh_token 流或未知期限),返 false
 * - 否则:`expiresAt - now ≤ skewMs` → true
 *
 * 调用方通常:先 pick → 再 shouldRefresh → 若 true 则先 refresh 再用。
 */
export function shouldRefresh(expiresAt: Date | null, now: Date, skewMs: number): boolean {
  if (expiresAt === null) return false
  return expiresAt.getTime() - now.getTime() <= skewMs
}
