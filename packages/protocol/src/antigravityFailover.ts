/**
 * Sticky Antigravity Failover policy & dual-layer circuit breaker (OCV5-1090).
 *
 * Pure, zero-I/O single source of truth shared by Master (`@openclaude/commercial`)
 * and Container Gateway (`@openclaude/gateway`) so every non-Antigravity model
 * (and Antigravity local <-> remote pairs) can seamlessly fail over to a
 * capability-matched Antigravity backup model while preserving KV prefix cache
 * hit rates (>90% via OCV5-781/782 sticky launchHome + session pin).
 *
 * Design invariants:
 *   1. Capability-matched failover chains:
 *      - flagship (gpt-6.3-astra*, gpt-6.2-astra*, MiniMax-M4, k3.1-pro, retired cursor/grok)
 *        -> neon -> carbon -> neon-remote
 *      - balanced (gpt-6.2-sol*, kimi-k3, k3-256k, MiniMax-M3)
 *        -> neon -> hydrogen -> neon-remote
 *      - fast (deepseek-v4-flash, gpt-6-luna*)
 *        -> hydrogen -> neon -> hydrogen-remote
 *      - antigravity local <-> remote mutual failover
 *   2. Global health breaker: consecutive failures >= threshold (or 1x for
 *      immediateTrip errors like quota_exhausted / no_available_account /
 *      model_disabled) opens exponential cooldown (60s -> 180s -> 300s cap),
 *      enabling 0ms pre-flight failover instead of repeated upstream timeouts.
 *   3. Session-level sticky pin (30min sliding TTL, LRU-bounded): once a session
 *      fails over `fromModel -> failoverModel`, subsequent turns requesting the
 *      same `fromModel` stay pinned on `failoverModel` to avoid cache-destroying
 *      flapping. Explicit user switch to a different model clears the pin.
 *   4. Never triggers failover for user-caused / permanent-reject errors
 *      (user_cancelled, CONTENT_TOO_LARGE, UNAUTHORIZED_MODEL, INSUFFICIENT_BALANCE).
 */

export const ANTIGRAVITY_DEFAULT_STRONG_MODEL = 'antigravity-gemini-4-neon' as const
export const ANTIGRAVITY_DEFAULT_ARCHITECT_MODEL = 'antigravity-gemini-4-carbon' as const
export const ANTIGRAVITY_DEFAULT_FAST_MODEL = 'antigravity-gemini-4-neon' as const

export type AntigravityFailoverTier =
  | 'flagship'
  | 'balanced'
  | 'fast'
  | 'antigravity_local'
  | 'antigravity_remote'

export type AntigravityFailoverReason =
  | 'session_sticky_pin'
  | 'circuit_open'
  | 'model_unroutable'
  | 'rate_limit'
  | 'quota_exhausted'
  | 'no_available_account'
  | 'model_disabled'
  | 'upstream_5xx'
  | 'timeout'
  | 'upstream_disconnected'
  | 'auth_failed'
  | 'upstream_failed'

export interface RecoverableFailoverClassification {
  readonly recoverable: boolean
  readonly reason: AntigravityFailoverReason
  /** True when a single occurrence should immediately open the global breaker (no 2nd wasted attempt). */
  readonly immediateTrip: boolean
}

export interface SessionFailoverPin {
  readonly fromModel: string
  readonly failoverModel: string
  readonly reason: AntigravityFailoverReason
  readonly pinnedAtMs: number
  readonly expiresAtMs: number
}

export interface FailoverSelectionResult {
  readonly fromModel: string
  readonly toModel: string
  readonly reason: AntigravityFailoverReason
  readonly sticky: boolean
  readonly tier: AntigravityFailoverTier
}

export interface AntigravityFailoverControllerOptions {
  /** Consecutive transient errors needed to open breaker (default 2). */
  readonly failureThreshold?: number
  /** Base cooldown ms when breaker first opens (default 60_000). */
  readonly baseCooldownMs?: number
  /** Max exponential cooldown cap ms (default 300_000). */
  readonly maxCooldownMs?: number
  /** Session sticky pin sliding TTL ms (default 30 * 60_000 = 30min). */
  readonly sessionPinTtlMs?: number
  /** Max tracked session pins before oldest eviction (default 2048). */
  readonly maxSessionPins?: number
  /** Max tracked model health entries before oldest eviction (default 256). */
  readonly maxHealthEntries?: number
}

const DEFAULT_FAILURE_THRESHOLD = 2
const DEFAULT_BASE_COOLDOWN_MS = 60_000
const DEFAULT_MAX_COOLDOWN_MS = 300_000
const DEFAULT_SESSION_PIN_TTL_MS = 30 * 60_000
const DEFAULT_MAX_SESSION_PINS = 2048
const DEFAULT_MAX_HEALTH_ENTRIES = 256

const LOCAL_AGY_FAILOVER: Readonly<Record<string, readonly string[]>> = Object.freeze({
  'antigravity-gemini-4-neon': [
    'antigravity-gemini-4-neon-remote',
    'antigravity-gemini-4-carbon',
  ],
  'antigravity-gemini-4-carbon': [
    'antigravity-gemini-4-carbon-remote',
    'antigravity-gemini-4-neon',
  ],
  'antigravity-gemini-4-hydrogen': [
    'antigravity-gemini-4-neon',
    'antigravity-gemini-4-neon-remote',
    'antigravity-gemini-4-carbon',
  ],
  'antigravity-orchestrator-neon': [
    'antigravity-orchestrator-neon-remote',
    'antigravity-gemini-4-neon',
    'antigravity-gemini-4-carbon',
  ],
  'antigravity-orchestrator-carbon': [
    'antigravity-orchestrator-carbon-remote',
    'antigravity-gemini-4-carbon',
    'antigravity-gemini-4-neon',
  ],
})

const REMOTE_AGY_FAILOVER: Readonly<Record<string, readonly string[]>> = Object.freeze({
  'antigravity-gemini-4-neon-remote': [
    'antigravity-gemini-4-neon',
    'antigravity-gemini-4-carbon-remote',
    'antigravity-gemini-4-carbon',
  ],
  'antigravity-gemini-4-carbon-remote': [
    'antigravity-gemini-4-carbon',
    'antigravity-gemini-4-neon-remote',
    'antigravity-gemini-4-neon',
  ],
  'antigravity-gemini-4-hydrogen-remote': [
    'antigravity-gemini-4-neon-remote',
    'antigravity-gemini-4-neon',
    'antigravity-gemini-4-carbon',
  ],
  'antigravity-orchestrator-neon-remote': [
    'antigravity-orchestrator-neon',
    'antigravity-gemini-4-neon',
    'antigravity-gemini-4-carbon',
  ],
  'antigravity-orchestrator-carbon-remote': [
    'antigravity-orchestrator-carbon',
    'antigravity-gemini-4-carbon',
    'antigravity-gemini-4-neon',
  ],
})

const FLAGSHIP_CHAIN: readonly string[] = Object.freeze([
  'antigravity-gemini-4-neon',
  'antigravity-gemini-4-carbon',
  'antigravity-gemini-4-neon-remote',
])

const BALANCED_CHAIN: readonly string[] = Object.freeze([
  'antigravity-gemini-4-neon',
  'antigravity-gemini-4-carbon',
  'antigravity-gemini-4-neon-remote',
])

const FAST_CHAIN: readonly string[] = Object.freeze([
  'antigravity-gemini-4-neon',
  'antigravity-gemini-4-neon-remote',
  'antigravity-gemini-4-carbon',
])

export function resolveAntigravityFailoverTier(modelId: string): AntigravityFailoverTier {
  const m = modelId.trim().toLowerCase()
  if (m.startsWith('antigravity-') && m.endsWith('-remote')) {
    return 'antigravity_remote'
  }
  if (m.startsWith('antigravity-') && !m.includes('claude') && !m.includes('gpt-oss')) {
    return 'antigravity_local'
  }
  if (
    m.includes('deepseek') ||
    m.includes('luna') ||
    m.includes('flash') ||
    m === 'cursor-auto'
  ) {
    return 'fast'
  }
  if (
    m.includes('astra') ||
    m.includes('minimax-m4') ||
    m.includes('k3.1-pro') ||
    m.includes('opus') ||
    m.includes('grok-build') ||
    m.includes('cursor-grok') ||
    m.includes('claude')
  ) {
    return 'flagship'
  }
  return 'balanced'
}

export function resolveAntigravityFailoverChain(modelId: string): readonly string[] {
  const m = modelId.trim().toLowerCase()
  if (Object.prototype.hasOwnProperty.call(LOCAL_AGY_FAILOVER, m)) {
    return LOCAL_AGY_FAILOVER[m]!
  }
  if (Object.prototype.hasOwnProperty.call(REMOTE_AGY_FAILOVER, m)) {
    return REMOTE_AGY_FAILOVER[m]!
  }
  const tier = resolveAntigravityFailoverTier(m)
  if (tier === 'antigravity_remote') {
    const localMirror = m.replace(/-remote$/, '')
    return [localMirror, ...FLAGSHIP_CHAIN].filter((c, i, arr) => c !== m && arr.indexOf(c) === i)
  }
  if (tier === 'antigravity_local') {
    const remoteMirror = `${m}-remote`
    return [remoteMirror, ...FLAGSHIP_CHAIN].filter((c, i, arr) => c !== m && arr.indexOf(c) === i)
  }
  if (tier === 'flagship') return FLAGSHIP_CHAIN
  if (tier === 'fast') return FAST_CHAIN
  return BALANCED_CHAIN
}

const NON_RECOVERABLE_RE =
  /user_cancelled|cancelled|aborted|content_too_large|attachment_invalid|unauthorized_model|insufficient_balance|wallet_insufficient|credit_insufficient|payment_required|invalid_request|bad_request|400\b|402\b|413\b/i

export function isRecoverableFailoverError(errOrCode: unknown): RecoverableFailoverClassification {
  const parts: string[] = []
  let httpStatus: number | undefined
  if (typeof errOrCode === 'string') {
    parts.push(errOrCode)
  } else if (errOrCode && typeof errOrCode === 'object') {
    const rec = errOrCode as Record<string, unknown>
    if (typeof rec.code === 'string') parts.push(rec.code)
    if (typeof rec.name === 'string') parts.push(rec.name)
    if (typeof rec.errorCode === 'string') parts.push(rec.errorCode)
    if (typeof rec.reason === 'string') parts.push(rec.reason)
    if (typeof rec.message === 'string') parts.push(rec.message)
    if (typeof rec.httpStatus === 'number') httpStatus = rec.httpStatus
    else if (typeof rec.status === 'number') httpStatus = rec.status
  }
  const text = parts.join(' ').trim()
  if (!text && httpStatus === undefined) {
    return { recoverable: false, reason: 'upstream_failed', immediateTrip: false }
  }
  if (NON_RECOVERABLE_RE.test(text) || httpStatus === 400 || httpStatus === 402 || httpStatus === 413) {
    return { recoverable: false, reason: 'upstream_failed', immediateTrip: false }
  }
  if (
    /quota_exhausted|usage_limit|insufficient_quota|out_of_quota|limit_reached|billing_hard_limit|quota\s+exceeded/i.test(
      text,
    )
  ) {
    return { recoverable: true, reason: 'quota_exhausted', immediateTrip: true }
  }
  if (
    /no_available_account|no_account|account_pool|all_accounts|codexrouteunavailable|codex_unavailable|codex_capacity|route_unavailable|delegate_codex_route_unavailable|grok_route_denied|antigravity_route_required/i.test(
      text,
    )
  ) {
    return { recoverable: true, reason: 'no_available_account', immediateTrip: true }
  }
  if (/model_not_available|model_disabled|model_retired|model_unavailable|unroutable/i.test(text)) {
    return { recoverable: true, reason: 'model_disabled', immediateTrip: true }
  }
  if (/429\b|rate_limit|too_many_requests|throttl/i.test(text) || httpStatus === 429) {
    return { recoverable: true, reason: 'rate_limit', immediateTrip: false }
  }
  if (/401\b|403\b|unauthorized|invalid_api_key|token_expired|auth_failed/i.test(text) || httpStatus === 401 || httpStatus === 403) {
    return { recoverable: true, reason: 'auth_failed', immediateTrip: true }
  }
  if (/timeout|timed\s*out|etimedout|deadline_exceeded|504\b|408\b/i.test(text) || httpStatus === 408 || httpStatus === 504) {
    return { recoverable: true, reason: 'timeout', immediateTrip: false }
  }
  if (/econnreset|econnrefused|epipe|socket\s+hang\s+up|disconnected|network_transient|fetch\s+failed/i.test(text)) {
    return { recoverable: true, reason: 'upstream_disconnected', immediateTrip: false }
  }
  if (/500\b|502\b|503\b|529\b|overloaded|service_unavailable|bad_gateway|upstream_5xx|upstream_error|upstream_failed|model_capacity/i.test(text) || (httpStatus !== undefined && httpStatus >= 500)) {
    return { recoverable: true, reason: 'upstream_5xx', immediateTrip: false }
  }
  return { recoverable: false, reason: 'upstream_failed', immediateTrip: false }
}

interface ModelHealthState {
  consecutiveFailures: number
  tripCount: number
  cooldownUntilMs: number
  halfOpenProbeInFlight: boolean
  lastReason: AntigravityFailoverReason
  updatedAtMs: number
}

export class AntigravityFailoverController {
  private readonly failureThreshold: number
  private readonly baseCooldownMs: number
  private readonly maxCooldownMs: number
  private readonly sessionPinTtlMs: number
  private readonly maxSessionPins: number
  private readonly maxHealthEntries: number
  private readonly health = new Map<string, ModelHealthState>()
  private readonly sessionPins = new Map<string, SessionFailoverPin>()

  constructor(opts: AntigravityFailoverControllerOptions = {}) {
    this.failureThreshold = Math.max(1, Math.floor(opts.failureThreshold ?? DEFAULT_FAILURE_THRESHOLD))
    this.baseCooldownMs = Math.max(1_000, Math.floor(opts.baseCooldownMs ?? DEFAULT_BASE_COOLDOWN_MS))
    this.maxCooldownMs = Math.max(this.baseCooldownMs, Math.floor(opts.maxCooldownMs ?? DEFAULT_MAX_COOLDOWN_MS))
    this.sessionPinTtlMs = Math.max(1_000, Math.floor(opts.sessionPinTtlMs ?? DEFAULT_SESSION_PIN_TTL_MS))
    this.maxSessionPins = Math.max(16, Math.floor(opts.maxSessionPins ?? DEFAULT_MAX_SESSION_PINS))
    this.maxHealthEntries = Math.max(16, Math.floor(opts.maxHealthEntries ?? DEFAULT_MAX_HEALTH_ENTRIES))
  }

  private normalizeModel(modelId: string): string {
    return modelId.trim().toLowerCase()
  }

  private setBounded<K, V>(map: Map<K, V>, key: K, value: V, maxSize: number): void {
    if (map.has(key)) map.delete(key)
    map.set(key, value)
    while (map.size > maxSize) {
      const oldest = map.keys().next().value
      if (oldest === undefined) break
      map.delete(oldest)
    }
  }

  recordFailure(
    modelId: string,
    reason: AntigravityFailoverReason,
    opts?: { immediateTrip?: boolean; now?: number },
  ): { tripped: boolean; cooldownUntilMs: number } {
    const key = this.normalizeModel(modelId)
    if (!key) return { tripped: false, cooldownUntilMs: 0 }
    const now = opts?.now ?? Date.now()
    const prev = this.health.get(key)
    const consecutiveFailures = (prev?.consecutiveFailures ?? 0) + 1
    const shouldTrip = opts?.immediateTrip === true || consecutiveFailures >= this.failureThreshold || prev?.halfOpenProbeInFlight === true
    let tripCount = prev?.tripCount ?? 0
    let cooldownUntilMs = prev?.cooldownUntilMs ?? 0
    if (shouldTrip) {
      tripCount += 1
      const factor = 3 ** Math.min(tripCount - 1, 3)
      const cooldownMs = Math.min(this.maxCooldownMs, this.baseCooldownMs * factor)
      cooldownUntilMs = now + cooldownMs
    }
    this.setBounded(
      this.health,
      key,
      {
        consecutiveFailures,
        tripCount,
        cooldownUntilMs,
        halfOpenProbeInFlight: false,
        lastReason: reason,
        updatedAtMs: now,
      },
      this.maxHealthEntries,
    )
    return { tripped: shouldTrip, cooldownUntilMs }
  }

  recordSuccess(modelId: string, now = Date.now()): void {
    const key = this.normalizeModel(modelId)
    if (!key) return
    const prev = this.health.get(key)
    if (!prev) return
    this.setBounded(
      this.health,
      key,
      {
        consecutiveFailures: 0,
        tripCount: 0,
        cooldownUntilMs: 0,
        halfOpenProbeInFlight: false,
        lastReason: prev.lastReason,
        updatedAtMs: now,
      },
      this.maxHealthEntries,
    )
  }

  isModelTripped(modelId: string, now = Date.now(), opts?: { claimHalfOpenProbe?: boolean }): boolean {
    const key = this.normalizeModel(modelId)
    const st = this.health.get(key)
    if (!st || st.cooldownUntilMs <= 0) return false
    if (now < st.cooldownUntilMs) return true
    if (st.halfOpenProbeInFlight) return true
    if (opts?.claimHalfOpenProbe) {
      st.halfOpenProbeInFlight = true
      st.updatedAtMs = now
    }
    return false
  }

  pinSessionFailover(
    sessionKey: string,
    fromModel: string,
    failoverModel: string,
    reason: AntigravityFailoverReason,
    now = Date.now(),
  ): SessionFailoverPin {
    const cleanKey = sessionKey.trim()
    const pin: SessionFailoverPin = {
      fromModel: this.normalizeModel(fromModel),
      failoverModel: failoverModel.trim(),
      reason,
      pinnedAtMs: now,
      expiresAtMs: now + this.sessionPinTtlMs,
    }
    if (cleanKey) {
      this.setBounded(this.sessionPins, cleanKey, pin, this.maxSessionPins)
    }
    return pin
  }

  /** Quotes are not turns. Never refresh TTL/LRU or clear a pin on a different selection. */
  peekSessionFailoverPin(
    sessionKey: string | undefined,
    requestedModel: string,
    now = Date.now(),
  ): SessionFailoverPin | null {
    const cleanKey = sessionKey?.trim()
    if (!cleanKey) return null
    const existing = this.sessionPins.get(cleanKey)
    if (!existing || now >= existing.expiresAtMs) return null
    return existing.fromModel === this.normalizeModel(requestedModel) ? existing : null
  }

  getSessionFailoverPin(
    sessionKey: string | undefined,
    requestedModel: string,
    now = Date.now(),
  ): SessionFailoverPin | null {
    const cleanKey = sessionKey?.trim()
    if (!cleanKey) return null
    const existing = this.peekSessionFailoverPin(cleanKey, requestedModel, now)
    if (!existing) {
      // Expired or explicitly switched by a real turn.
      this.sessionPins.delete(cleanKey)
      return null
    }
    // Slide TTL on hit to keep KV prefix cache warm across active multi-turn dialogue.
    const refreshed: SessionFailoverPin = { ...existing, expiresAtMs: now + this.sessionPinTtlMs }
    this.setBounded(this.sessionPins, cleanKey, refreshed, this.maxSessionPins)
    return refreshed
  }

  clearSessionFailoverPin(sessionKey: string | undefined): void {
    const cleanKey = sessionKey?.trim()
    if (cleanKey) this.sessionPins.delete(cleanKey)
  }

  private pickBackup(
    fromModel: string,
    isRoutable: (candidate: string) => boolean,
    now: number,
  ): string | null {
    const fromNorm = this.normalizeModel(fromModel)
    const chain = resolveAntigravityFailoverChain(fromNorm)
    // First pass: prefer routable & non-tripped Antigravity backups.
    for (const candidate of chain) {
      if (this.normalizeModel(candidate) === fromNorm) continue
      if (!isRoutable(candidate)) continue
      if (this.isModelTripped(candidate, now)) continue
      return candidate
    }
    // Second pass: if all backups are cooling down, still try any routable Antigravity backup over hard failure.
    for (const candidate of chain) {
      if (this.normalizeModel(candidate) === fromNorm) continue
      if (isRoutable(candidate)) return candidate
    }
    return null
  }

  /**
   * 0ms pre-flight failover check:
   *  1. Active session sticky pin (keeps KV prefix cache hot across turns);
   *  2. Requested model not routable (disabled / retired);
   *  3. Requested model currently tripped in global health breaker.
   */
  selectPreflightFailover(args: {
    sessionKey?: string
    requestedModel: string
    isRoutable: (candidate: string) => boolean
    now?: number
  }): FailoverSelectionResult | null {
    const now = args.now ?? Date.now()
    const requested = args.requestedModel.trim()
    if (!requested) return null
    const tier = resolveAntigravityFailoverTier(requested)

    // 1. Honor existing session sticky pin first (0ms, preserves KV cache)
    const pin = this.getSessionFailoverPin(args.sessionKey, requested, now)
    if (pin && args.isRoutable(pin.failoverModel) && !this.isModelTripped(pin.failoverModel, now)) {
      return {
        fromModel: requested,
        toModel: pin.failoverModel,
        reason: 'session_sticky_pin',
        sticky: true,
        tier,
      }
    }

    // 2. Requested model is currently unroutable / retired
    const primaryRoutable = args.isRoutable(requested)
    if (!primaryRoutable) {
      const backup = this.pickBackup(requested, args.isRoutable, now)
      if (!backup) return null
      if (args.sessionKey) {
        this.pinSessionFailover(args.sessionKey, requested, backup, 'model_unroutable', now)
      }
      return {
        fromModel: requested,
        toModel: backup,
        reason: 'model_unroutable',
        sticky: Boolean(args.sessionKey),
        tier,
      }
    }

    // 3. Global breaker tripped -> 0ms failover without waiting for timeout
    if (this.isModelTripped(requested, now, { claimHalfOpenProbe: true })) {
      const backup = this.pickBackup(requested, args.isRoutable, now)
      if (!backup) return null
      if (args.sessionKey) {
        this.pinSessionFailover(args.sessionKey, requested, backup, 'circuit_open', now)
      }
      return {
        fromModel: requested,
        toModel: backup,
        reason: 'circuit_open',
        sticky: Boolean(args.sessionKey),
        tier,
      }
    }

    return null
  }

  /**
   * Runtime failover on zero-output recoverable upstream failure:
   * records global failure + pins session to backup Antigravity model.
   */
  selectRuntimeFailover(args: {
    sessionKey?: string
    failedModel: string
    reason: AntigravityFailoverReason
    immediateTrip?: boolean
    isRoutable: (candidate: string) => boolean
    now?: number
  }): FailoverSelectionResult | null {
    const now = args.now ?? Date.now()
    const failed = args.failedModel.trim()
    if (!failed) return null
    this.recordFailure(failed, args.reason, { immediateTrip: args.immediateTrip, now })
    const backup = this.pickBackup(failed, args.isRoutable, now)
    if (!backup) return null
    if (args.sessionKey) {
      this.pinSessionFailover(args.sessionKey, failed, backup, args.reason, now)
    }
    return {
      fromModel: failed,
      toModel: backup,
      reason: args.reason,
      sticky: Boolean(args.sessionKey),
      tier: resolveAntigravityFailoverTier(failed),
    }
  }

  snapshotStats(now = Date.now()): {
    trackedModels: number
    trippedModels: string[]
    activeSessionPins: number
  } {
    const trippedModels: string[] = []
    for (const [k, st] of this.health.entries()) {
      if (st.cooldownUntilMs > now) trippedModels.push(k)
    }
    let activeSessionPins = 0
    for (const pin of this.sessionPins.values()) {
      if (pin.expiresAtMs > now) activeSessionPins += 1
    }
    return {
      trackedModels: this.health.size,
      trippedModels,
      activeSessionPins,
    }
  }
}

export function formatAntigravityFailoverNotice(args: {
  fromModel: string
  toModel: string
  reason: AntigravityFailoverReason
  isAudit?: boolean
}): string {
  const reasonLabel: Record<AntigravityFailoverReason, string> = {
    session_sticky_pin: '沿用本会话反重力补位（保缓存）',
    circuit_open: '原线路冷却熔断中',
    model_unroutable: '原模型当前不可用/已退役',
    rate_limit: '触发限流 (429)',
    quota_exhausted: '额度已耗尽',
    no_available_account: '无可用上游账号/路由',
    model_disabled: '模型已下线',
    upstream_5xx: '上游服务异常 (5xx)',
    timeout: '上游响应超时',
    upstream_disconnected: '上游连接中断',
    auth_failed: '上游鉴权异常',
    upstream_failed: '上游请求失败',
  }
  const suffix = args.isAudit ? '（注意：已降级补位，非原跨家族审计型号）' : ''
  return `模型 \`${args.fromModel}\` ${reasonLabel[args.reason]}，已自动无缝切换至 \`${args.toModel}\` 补位${suffix}。`
}
