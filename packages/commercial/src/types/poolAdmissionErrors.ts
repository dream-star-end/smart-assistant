export const ERR_ACCOUNT_POOL_UNAVAILABLE = 'ERR_ACCOUNT_POOL_UNAVAILABLE'
export const ERR_ACCOUNT_POOL_BUSY = 'ERR_ACCOUNT_POOL_BUSY'
export const ERR_SESSION_PIN_UNBOUND = 'ERR_SESSION_PIN_UNBOUND'
export const ERR_SESSION_PIN_UNAVAILABLE = 'ERR_SESSION_PIN_UNAVAILABLE'

export class AccountPoolUnavailableError extends Error {
  readonly code = ERR_ACCOUNT_POOL_UNAVAILABLE
  /**
   * 结构化原因 — 给调用方按 reason 做 metric 分桶 / 日志 facet 用,而不是
   * substring-match `err.message`(message 带 "account pool unavailable: " 前缀,
   * 多桶共存场景下容易写错匹配)。当前已知值:'no_active' / 'no_uuid' / 自由 string。
   */
  readonly reason: string
  constructor(reason: string) {
    super(`account pool unavailable: ${reason}`)
    this.name = 'AccountPoolUnavailableError'
    this.reason = reason
  }
}

/**
 * 所有 active 账号都到达 per-account in-flight 并发上限时抛出。
 *
 * 和 `AccountPoolUnavailableError`(无 active / 全 cooldown / 全 vanished)区分:
 *   - Unavailable → 503(池子确实不可用,需要运维介入)
 *   - Busy        → 429 + Retry-After(瞬时过载,前端 retry 即可)
 */
export class AccountPoolBusyError extends Error {
  readonly code = ERR_ACCOUNT_POOL_BUSY
  constructor(reason: string) {
    super(`account pool busy: ${reason}`)
    this.name = 'AccountPoolBusyError'
  }
}

/**
 * v3 反关联根治 — session pin 已标记 'unbound' 时抛。
 *
 * 触发场景:
 *   - 该 (user_id, session_id) 原本 pinned 到某个 account,该 account 后来被
 *     banned/disabled,store.transitionAccountStatus / updateAccount cascade
 *     更新 csap.status='unbound'。
 *   - 用户下一次请求命中 unbound pin → 不许在同 session 内换号(避免 cascade-ban),
 *     强制走"reset session"路径:前端 fresh 新 session_id,scheduler 重新选号。
 *
 * HTTP 映射:409 Conflict + body 形如
 *   `{ error: { type: 'session_pin_unbound', action: 'reset_session', message: '...' } }`
 *
 * 注意:retryable=false — 同 session 重试只会再次 hit 同一 unbound pin。
 */
export class SessionPinUnboundError extends Error {
  readonly code = ERR_SESSION_PIN_UNBOUND
  readonly retryable = false
  readonly action = 'reset_session' as const
  /**
   * 客户端在收到这个错误后**应该**采取的恢复策略:
   *   - 'force_repin' — 客户端可以选择对同一 session 重发请求并打 `x-force-repin: 1`
   *     头(scheduler 会强制 repin 到新账号,session_id 不变)。这是"保留对话历史"
   *     的路径,前端默认走这条 —— 用户感知层面只是"上一轮失败,自动重试一次"。
   *
   * 注意:`action='reset_session'` 仍然在 body 里,作为**fallback 语义**给老前端
   * (不识别 retry_strategy 字段)用 —— 老客户端继续走"开新会话"路径,新客户端
   * 走 force_repin 路径,两边都不会卡死。
   */
  readonly retryStrategy = 'force_repin' as const
  constructor(message = 'session pin has been unbound; retry with x-force-repin: 1 to keep conversation history') {
    super(message)
    this.name = 'SessionPinUnboundError'
  }
}

/**
 * v3 反关联根治 — session pin 指向的 account 暂时不可用(active 池里找不到)。
 *
 * 触发场景:
 *   - pin.status='active' 但 pin.account_id 当前 status != 'active'(短暂 cooldown
 *     / token AEAD 损坏 / 并发刚被 disable 还没 cascade 完 csap)。
 *   - 跟 SessionPinUnboundError 区分:Unbound 是终态(账号死了),Unavailable 是
 *     瞬时态(账号可能马上恢复或马上被 cascade 标 unbound)。
 *
 * HTTP 映射:503 Service Unavailable + retryable=true。前端 backoff retry,
 * 几秒后:
 *   - 账号恢复 → 命中同一 pin 继续服务
 *   - 账号确认死 → cascade 完成 → 下次 retry 命中 unbound → 转 409 提示 reset
 */
export class SessionPinTemporarilyUnavailableError extends Error {
  readonly code = ERR_SESSION_PIN_UNAVAILABLE
  readonly retryable = true
  /**
   * 距离 pin 上的账号恢复 active 还需要等多久(毫秒)。
   *   - 来自 `readAccountRecoveryHint`(读 cooldown_until - now)。
   *   - `0` 表示"几乎立即可重试"(account 在 SELECT 和重读之间刚 flip 回 active,
   *     或 cooldown_until 已过期但 status 还没翻);scheduler pick() facade 的
   *     immediateRetries 路径会吞掉,不让客户端拿到 Retry-After=0 这种奇怪值。
   *
   * HTTP 层做 `Math.max(1, Math.ceil(retryAfterMs / 1000))` 转 Retry-After 秒,
   * **同时**在 body 里给 `retry_after_ms` 精确字段供新客户端用。
   */
  readonly retryAfterMs: number
  /**
   * 客户端用尽 Retry-After 后还失败时**应该**怎么办的 hint:
   *   - 'force_repin_after_retry' — 等 retryAfterMs 后重试一次;若仍 503,改打
   *     `x-force-repin: 1` 强制切号(此时 cooldown 多半已 cascade 成 banned/
   *     disabled,server 会走 self-heal cascade → 抛 409 unbound,客户端再走
   *     force_repin 路径关闭循环)。
   *
   * 这是给客户端"用户体验补丁层"用的:让前端可以无 UI 自动闭环,boss 看到的就是
   * "请求慢了一会儿但成功了",而不是"反复转圈"。
   */
  readonly fallbackStrategy = 'force_repin_after_retry' as const
  /**
   * server 侧 retryAfterMs 合法上限:24h。
   *
   * 远超 cooldown 设计区间(秒~分钟级),此处仅作为防御性 cap 阻断 NaN/Infinity 或上游
   * 计算出离谱值时把"Retry-After: NaN" / 巨大整数泄漏给 HTTP 层。命中 cap 等价于
   * 表达"非常长别等了,直接 fallback 走 force_repin",客户端 UX 仍然闭环。
   */
  static readonly MAX_RETRY_AFTER_MS = 24 * 60 * 60 * 1000
  constructor(message: string, retryAfterMs: number) {
    super(message)
    this.name = 'SessionPinTemporarilyUnavailableError'
    // NaN / Infinity / -Infinity 一律归 0(走 immediate retry 路径),避免 HTTP 层
    // Retry-After 出现 "NaN" 或 body retry_after_ms=null。有限值再 floor + clamp。
    this.retryAfterMs = Number.isFinite(retryAfterMs)
      ? Math.min(
          SessionPinTemporarilyUnavailableError.MAX_RETRY_AFTER_MS,
          Math.max(0, Math.floor(retryAfterMs)),
        )
      : 0
  }
}
