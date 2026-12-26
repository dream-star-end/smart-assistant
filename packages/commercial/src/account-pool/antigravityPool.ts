/**
 * OCV5-424 — the gemini pool's scheduling for Antigravity Google AI
 * subscription accounts (gemini_oauth_accounts, OCV5-415). Replaces the
 * interim copy of the policy: account-level outcomes now go through the shared
 * pool policy (policy/decide via policy/tableMembers), and recovery from an
 * auth cooldown is the shared recovery actor's probe (geminiPoolAdapter:
 * the stored grant still refreshes), not the next turn.
 *
 * Invariants (same for every pool):
 *   - never writes status='disabled' (admin intent only, disabled_by='admin');
 *   - every automatic state is a cooldown that expires or is probed, so nothing
 *     needs a human;
 *   - a burst 429 never rotates credentials. Only a confirmed quota refusal
 *     can spill a self-contained generate to a different ready member once.
 * A 5xx on a generate call is the model's, not the account's: it only moves
 * counters here and cools that model on that account in Redis
 * (antigravityModelCooldown.ts).
 */
import type { Pool } from 'pg'
import { antigravityCliModelId, antigravityDirectoryUpstreamModels } from '@openclaude/protocol'
import {
  ANTIGRAVITY_ELIGIBILITY_PROBE_ID,
  ANTIGRAVITY_QUOTA_TTL_MS,
  type AntigravityModelAvailability,
  extractSanitizedAntigravityReason,
} from './antigravityQuota.js'
import { getPool } from '../db/index.js'
import { query } from '../db/queries.js'
import { DEFAULT_POLICY, type PolicyConfig } from './policy/decide.js'
import type { PoolOutcome } from './policy/outcome.js'
import { GEMINI_OAUTH_MEMBERS, applyTableMemberOutcome } from './policy/tableMembers.js'
import {
  affinitySettings,
  antigravityAdmissionLimits,
  inflightCount,
  reserveInflight,
  resolveAffinity,
  underRateCap,
  type AffinityAction,
  type AffinitySettings,
} from './policy/affinity.js'
import { healthWeight, rankWRH } from './policy/select.js'

export type AntigravityPoolOutcome =
  | { kind: 'success' }
  | { kind: 'rate_limited'; retryAfterMs: number | null }
  | { kind: 'quota_exhausted'; resetAt: Date | null }
  | { kind: 'auth_invalid' }
  | { kind: 'upstream_error' }
  /** 5xx on a generate call: the model, not the account (antigravityModelCooldown). */
  | { kind: 'model_unavailable' }
  | { kind: 'network' }
  | { kind: 'client_error' }

const SEC = 1000

/** Parse Retry-After (seconds or HTTP-date). */
export function parseRetryAfterMs(
  value: string | string[] | undefined,
  now: number,
): number | null {
  const raw = Array.isArray(value) ? value[0] : value
  if (!raw) return null
  const trimmed = raw.trim()
  if (/^\d+$/.test(trimmed)) return Number(trimmed) * SEC
  const date = Date.parse(trimmed)
  return Number.isFinite(date) ? Math.max(0, date - now) : null
}

/** Cloud Code upstream status → pool outcome. */
export function classifyAntigravityUpstream(
  status: number,
  headers: Record<string, string | string[] | undefined>,
  now: number,
): AntigravityPoolOutcome {
  if (status < 400) return { kind: 'success' }
  if (status === 429)
    return { kind: 'rate_limited', retryAfterMs: parseRetryAfterMs(headers['retry-after'], now) }
  // 401 dead token; 403 PERMISSION_DENIED / VALIDATION_REQUIRED is account-level.
  if (status === 401 || status === 403) return { kind: 'auth_invalid' }
  if (status >= 500) return { kind: 'upstream_error' }
  return { kind: 'client_error' }
}


/** Only known paid tiers are ranked; the 'lite' spelling still denotes Ultra. */
export function isAntigravityUltra(tier: string | null | undefined): boolean {
  return tier === 'g1-ultra-tier' || tier === 'g1-ultra-lite-tier'
}

export function antigravityAccountSupportsModel(models: AntigravityModelAvailability | null | undefined, modelId: string, now: number): boolean {
  // Preserve existing legacy accounts until their first background refresh.
  // Newly introduced Claude 5.5 must have affirmative directory evidence.
  if (!models) return modelId === 'antigravity-gemini-3.8-flash' || modelId === 'antigravity-gpt-oss-120b'
  let ids = [...antigravityDirectoryUpstreamModels(modelId)]
  if (modelId === 'antigravity-gemini-3.8-flash' && models['gemini-3.8-flash-tiered']) ids = ['gemini-3.8-flash-tiered']
  if (ids.length === 0) return false
  return ids.every((id) => {
    const q = models[id]
    if (!q) return false
    if (q.remainingFraction !== 0) return true
    const reset = q.resetTime === null ? Number.NaN : Date.parse(q.resetTime)
    return Number.isFinite(reset) && reset <= now
  })
}

export interface AntigravityAccountPick {
  accountId: bigint
  email: string
  /** How user affinity chose it (absent without a userId). */
  affinity?: AffinityAction
  /** Directory availability snapshot read during pick (used to intersect local swarm member models). */
  availableModels?: AntigravityModelAvailability | null
}

/** Affinity key of the Antigravity subscription pool (one binding per user). */
export const ANTIGRAVITY_AFFINITY_SERVICE = 'antigravity'

// Auto-Dream is deferrable. Keep at least a fifth of the observed upstream
// allowance and local admission capacity for interactive turns.
const dreamReserve = 0.2

/** Keep the preferred pool under both thresholds. In selfhost, a full account is
 * still eligible for a delegate if the rolling minute budget has room. */
function preferredCapacity<T extends { id: string }>(
  rows: T[], caps: AffinitySettings, limits: ReturnType<typeof antigravityAdmissionLimits>,
): T[] {
  const rated = (r: T) => underRateCap(ANTIGRAVITY_AFFINITY_SERVICE, r.id, caps.antigravityRatePerMin)
  const open = rows.filter((r) => inflightCount(ANTIGRAVITY_AFFINITY_SERVICE, r.id) < caps.antigravityInflight && rated(r))
  if (open.length || limits === 'strict') return open
  return limits === 'rate-only' ? rows.filter(rated) : rows
}

/**
 * Account for this turn. Selectable = active, or an expired rate-limit/quota/
 * upstream cooldown (half-open); an auth/credential cooldown waits for the
 * recovery probe. `skip` drops accounts on which the turn's model is cooling.
 *
 * With a userId the shared user affinity decides (docs/ocv5-424-user-affinity.md):
 * the user's bound account when selectable; another one for this turn only when
 * it is temporarily out (this model cooling, short cooldown); a rebind when it is
 * persistently out; new users go to the account with the fewest bound users.
 * Without a userId: healthiest, then least recently used (legacy order).
 */
export async function pickAntigravityAccount(
  deps: {
    pool?: Pick<Pool, 'query'>
    skip?: (accountId: bigint) => Promise<boolean>
    userId?: bigint | null
    modelId?: string
    /**
     * Reserve an in-flight unit for this turn under this token (the requestId) as
     * part of the pick, with no await between the cap check and the reservation.
     * The caller releases it with releaseInflight(token) if the turn is not admitted;
     * settlement releases it otherwise.
     */
    reserveToken?: string
    /**
     * Delegate turns enforce the rolling minute budget; commercial also enforces
     * the per-account in-flight ceiling. Neither mode bypasses model/account eligibility.
     */
    strictCapacity?: boolean
    /** Private background lane. Always strict, even on a selfhost allowing delegate overflow. */
    autoDreamEffort?: 'medium' | 'high'
    /** Relay handoff: never half-open or overflow on behalf of a retry. */
    handoff?: boolean
  } = {},
): Promise<AntigravityAccountPick | null> {
  const dream = deps.autoDreamEffort !== undefined
  const wire = dream ? antigravityCliModelId(deps.modelId, deps.autoDreamEffort) : undefined
  if (dream && (!wire || !deps.userId || !deps.reserveToken || deps.handoff)) return null
  const res = await (deps.pool ?? getPool()).query<{
    id: string
    email: string
    health_score: number
    last_used_at: Date | null
    paid_tier: string | null
    status: string
    available_models: AntigravityModelAvailability | null
  }>(
    `SELECT id::text AS id, email, health_score, last_used_at, paid_tier, status, available_models FROM gemini_oauth_accounts
      WHERE disabled_by IS NULL
        AND (status = 'active'
             OR (status = 'cooldown' AND cooldown_until <= NOW()
                 AND cooldown_reason IN ('rate_limited', 'quota', 'upstream')))
      ORDER BY (status = 'active') DESC, health_score DESC, last_used_at ASC NULLS FIRST, id ASC`,
  )
  const usable: typeof res.rows = []
  for (const row of res.rows) {
    if ((deps.handoff || dream) && (row.status !== 'active' || row.health_score < 80 || !row.available_models)) continue
    if (dream && wire) {
      const now = Date.now()
      const quota = row.available_models?.[wire]
      const observedAt = quota?.observedAtMs
      const fraction = quota?.remainingFraction
      if (typeof observedAt !== 'number' || !Number.isSafeInteger(observedAt) || observedAt <= 0 ||
          observedAt > now || now - observedAt >= ANTIGRAVITY_QUOTA_TTL_MS ||
          typeof fraction !== 'number' || !(fraction > dreamReserve && fraction <= 1) ||
          (quota?.resetTime != null && !(Date.parse(quota.resetTime) > now))) continue
    }
    if (deps.modelId && !antigravityAccountSupportsModel(row.available_models, deps.modelId, Date.now())) continue
    if (deps.skip && (await deps.skip(BigInt(row.id)))) continue
    usable.push(row)
  }
  if (usable.length === 0) return null
  // Prefer healthy Ultra; an active but degraded member remains a last resort.
  const tier = (r: typeof usable[number]): number => r.status === 'cooldown' ? 3 : r.health_score < 80 ? 2 : isAntigravityUltra(r.paid_tier) ? 0 : 1
  usable.sort((a, b) => tier(a) - tier(b))
  if (deps.userId === undefined || deps.userId === null) {
    return {
      accountId: BigInt(usable[0].id),
      email: usable[0].email,
      availableModels: usable[0].available_models,
    }
  }
  const settings = await affinitySettings()
  const caps = dream ? {
    ...settings,
    antigravityInflight: Math.floor(settings.antigravityInflight * (1 - dreamReserve)),
    antigravityRatePerMin: Math.floor(settings.antigravityRatePerMin * (1 - dreamReserve)),
  } : settings
  if (dream && !(caps.antigravityInflight > 0 && caps.antigravityRatePerMin > 0)) return null
  const limits = deps.handoff || dream ? 'strict' : antigravityAdmissionLimits(deps.strictCapacity)
  const uncapped = preferredCapacity(usable, caps, limits)
  if (uncapped.length === 0) return null
  const bestTier = Math.min(...uncapped.map(tier))
  const candidates = uncapped.filter((r) => tier(r) === bestTier)
  let resolved: Awaited<ReturnType<typeof resolveAffinity>> = null
  try {
    resolved = await resolveAffinity({
      service: ANTIGRAVITY_AFFINITY_SERVICE,
      userId: deps.userId,
      candidates: candidates.map((r) => ({
        memberKind: 'account' as const,
        id: r.id,
        capacity: healthWeight(r.health_score),
        lastUsedAt: r.last_used_at,
      })),
      maxUsers: caps.maxUsersPerSubscription,
      boundState: async (b) => {
        const st = await (deps.pool ?? getPool()).query<{
          status: string
          cooldown_reason: string | null
          cooldown_until: Date | null
        }>(
          'SELECT status, cooldown_reason, cooldown_until FROM gemini_oauth_accounts WHERE id = $1',
          [b.memberId],
        )
        const row = st.rows[0]
        return row
          ? {
              status: row.status,
              cooldownReason: row.cooldown_reason,
              cooldownUntil: row.cooldown_until,
            }
          : { status: null, cooldownReason: null, cooldownUntil: null }
      },
    })
  } catch {
    // Affinity is best-effort: the store failing must not block a turn (legacy order serves).
    resolved = null
  }
  // Spill does not create a second persistent binding. Rendezvous ranking
  // keeps an old Pro user's spill stable across multiple Ultra accounts, even
  // as last_used_at changes, so the prompt cache can warm on one account.
  const stableSpill = resolved?.action === 'spill' ? rankWRH(candidates, {
    key: deps.userId.toString(), id: (r) => r.id, weight: (r) => healthWeight(r.health_score),
  })[0] : undefined
  const preferred = stableSpill ?? (resolved ? candidates.find((r) => r.id === resolved!.member.id) ?? candidates[0] : candidates[0])
  let row = preferred
  if (deps.reserveToken) {
    // Atomic check-and-reserve: a concurrent turn may have filled the preferred
    // account since the filter above; then this turn spills to the least busy one.
    // Order over every usable account (not only the ones that passed the cap
    // filter before the awaits above): capacity freed meanwhile is seen here.
    const order = [preferred.id, ...usable.filter((r) => r.id !== preferred.id)
      .sort((a, b) => tier(a) - tier(b) || inflightCount(ANTIGRAVITY_AFFINITY_SERVICE, a.id) - inflightCount(ANTIGRAVITY_AFFINITY_SERVICE, b.id))
      .map((r) => r.id)]
    const id = reserveInflight(
      ANTIGRAVITY_AFFINITY_SERVICE,
      order,
      deps.reserveToken,
      caps.antigravityInflight,
      Date.now(),
      caps.antigravityRatePerMin,
      limits,
    )
    if (id === null) return null
    row = usable.find((r) => r.id === id) ?? preferred
  }
  const action: AffinityAction | undefined = resolved ? (row.id === resolved.member.id ? resolved.action : 'spill') : undefined
  return {
    accountId: BigInt(row.id),
    email: row.email,
    availableModels: row.available_models,
    ...(action ? { affinity: action } : {}),
  }
}

/** Map an Antigravity outcome to the shared pool outcome (model_unavailable excluded). */
export function toPoolOutcome(
  outcome: Exclude<AntigravityPoolOutcome, { kind: 'model_unavailable' }>,
  detail: string | null,
): PoolOutcome {
  switch (outcome.kind) {
    case 'success':
      return { kind: 'success' }
    case 'rate_limited':
      return { kind: 'rate_limited', retryAfterMs: outcome.retryAfterMs }
    case 'quota_exhausted':
      return { kind: 'quota_exhausted', resetAt: outcome.resetAt }
    case 'auth_invalid':
      return { kind: 'auth_invalid', detail }
    case 'upstream_error':
      return { kind: 'upstream_error', detail }
    case 'network':
      return { kind: 'network', detail }
    case 'client_error':
      return { kind: 'client_error', detail }
  }
}

/** Sliding window for repeated Antigravity 403 escalation across probe_ok revivals (OCV5-1354). */
export const ANTIGRAVITY_403_STRIKE_WINDOW_MS = 24 * 60 * 60 * 1000
/** Maximum cooldown cap for repeated Antigravity 403 quarantine (finite, never writes disabled). */
export const ANTIGRAVITY_403_QUARANTINE_MAX_MS = 24 * 60 * 60 * 1000

const SAFE_TAG_RE = /^[A-Za-z0-9_+.-]{1,64}$/

function sanitizeTag(value: string | null | undefined, fallback: string): string {
  const trimmed = value?.trim() ?? ''
  return SAFE_TAG_RE.test(trimmed) ? trimmed : fallback
}

/** True when an auth/probe detail represents an Antigravity HTTP 403 / eligibility denial. */
export function isAntigravity403Detail(detail: string | null | undefined): boolean {
  if (!detail) return false
  return /antigravity_(?:http|eligibility_http)_403|antigravity_eligibility_denied|\bhttp_403\b/i.test(
    detail,
  )
}

/**
 * Credential-free, allowlisted `last_error` / `pool_events` summary for Antigravity 403s.
 * Always includes the sanitized reason and recovery probe identifier.
 */
export function formatAntigravity403ErrorSummary(opts: {
  rpc?: string | null
  reason?: string | null
  probe?: string | null
  strikes?: number | null
}): string {
  const parts = [`reason=${sanitizeTag(opts.reason, 'PERMISSION_DENIED')}`]
  if (opts.rpc) parts.push(`rpc=${sanitizeTag(opts.rpc, 'unknown')}`)
  parts.push(`probe=${sanitizeTag(opts.probe, ANTIGRAVITY_ELIGIBILITY_PROBE_ID)}`)
  if (typeof opts.strikes === 'number' && Number.isFinite(opts.strikes) && opts.strikes >= 1) {
    parts.push(`strikes=${Math.floor(opts.strikes)}/24h`)
  }
  return `antigravity_http_403:${parts.join(',')}`.slice(0, 200)
}

function enrichAntigravity403Summary(detail: string | null, strikes: number): string {
  if (detail?.startsWith('antigravity_http_403:')) {
    const rest = detail.slice('antigravity_http_403:'.length)
    const pairs = new Map<string, string>()
    for (const seg of rest.split(',')) {
      const idx = seg.indexOf('=')
      if (idx > 0) pairs.set(seg.slice(0, idx).trim(), seg.slice(idx + 1).trim())
    }
    return formatAntigravity403ErrorSummary({
      reason: pairs.get('reason') ?? extractSanitizedAntigravityReason(detail, 403),
      rpc: pairs.get('rpc') ?? null,
      probe: pairs.get('probe') ?? ANTIGRAVITY_ELIGIBILITY_PROBE_ID,
      strikes,
    })
  }
  return formatAntigravity403ErrorSummary({
    reason: extractSanitizedAntigravityReason(detail, 403),
    probe: ANTIGRAVITY_ELIGIBILITY_PROBE_ID,
    strikes,
  })
}

/**
 * Escalate repeated Antigravity 403 strikes within the 24h sliding window even
 * after intermediate `probe_ok` revivals or `success` resets:
 *   - 1st 403 (prior=0): level 0 → 5 min (single occasional 403 unharmed)
 *   - 2nd 403 (prior=1): level 3 → 40 min
 *   - 3rd 403 (prior=2): level 5 → 160 min (~2h 40m)
 *   - 4th 403 (prior=3): level 7 → 640 min (~10h 40m)
 *   - 5th+ 403 (prior>=4): capped at 24h long-term quarantine (finite)
 */
export function computeAntigravity403Backoff(priorStrikesInWindow: number): {
  minBackoffLevel: number
  policy: PolicyConfig
} {
  const prior = Math.max(0, Math.floor(priorStrikesInWindow))
  if (prior === 0) {
    return { minBackoffLevel: 0, policy: DEFAULT_POLICY }
  }
  return {
    minBackoffLevel: Math.min(DEFAULT_POLICY.maxBackoffLevel, prior * 2 + 1),
    policy: {
      ...DEFAULT_POLICY,
      authMaxMs: ANTIGRAVITY_403_QUARANTINE_MAX_MS,
    },
  }
}

/**
 * Count prior Antigravity 403 episodes for this account within the 24h sliding
 * window (after any explicit admin re-auth / re-enable reset).
 */
export async function countRecentAntigravity403Strikes(
  accountId: string,
  now: Date = new Date(),
  queryFn: typeof query = query,
): Promise<number> {
  const windowStart = new Date(now.getTime() - ANTIGRAVITY_403_STRIKE_WINDOW_MS)
  const res = await queryFn<{ cnt: number }>(
    `SELECT COUNT(*)::int AS cnt
       FROM pool_events
      WHERE member_kind = 'account'
        AND service = 'gemini'
        AND member_id = $1
        AND at >= GREATEST(
          $2::timestamptz,
          COALESCE(
            (SELECT MAX(at)
               FROM pool_events
              WHERE member_kind = 'account'
                AND service = 'gemini'
                AND member_id = $1
                AND outcome IN ('admin_reauth', 'admin_enable')),
            '-infinity'::timestamptz
          )
        )
        AND (
          (from_status = 'active' AND outcome LIKE 'auth_invalid:antigravity_http_403%')
          OR outcome LIKE 'probe_failed:antigravity_eligibility_http_403%'
          OR outcome LIKE 'probe_failed:antigravity_eligibility_denied%'
        )`,
    [accountId, windowStart],
  )
  return Number(res.rows[0]?.cnt ?? 0)
}

/**
 * Apply a turn's outcome to the account. Account-level outcomes use the shared
 * policy; a model 5xx only counts (its cooldown is per model, in Redis).
 */
export async function reportAntigravityOutcome(
  accountId: bigint,
  outcome: AntigravityPoolOutcome,
  detail: string | null,
  deps: {
    pool?: Pick<Pool, 'query'>
    now?: Date
    count403Strikes?: (accountId: string, now: Date) => Promise<number>
  } = {},
): Promise<void> {
  const id = accountId.toString()
  const msg = detail?.slice(0, 200) ?? null
  if (outcome.kind === 'model_unavailable') {
    await (deps.pool ?? getPool()).query(
      `UPDATE gemini_oauth_accounts SET fail_count = fail_count + 1, last_error = $2,
         last_used_at = NOW(), updated_at = NOW()
       WHERE id = $1 AND disabled_by IS NULL`,
      [id, msg],
    )
    return
  }
  const now = deps.now ?? new Date()
  let effectiveMsg = msg
  let tableOpts: Parameters<typeof applyTableMemberOutcome>[4] = deps.now ? { now } : undefined
  if (outcome.kind === 'auth_invalid' && isAntigravity403Detail(msg)) {
    const priorStrikes = await (deps.count403Strikes ?? countRecentAntigravity403Strikes)(
      id,
      now,
    ).catch(() => 0)
    const escalation = computeAntigravity403Backoff(priorStrikes)
    effectiveMsg = enrichAntigravity403Summary(msg, priorStrikes + 1)
    tableOpts = {
      minBackoffLevel: escalation.minBackoffLevel,
      escalateOnlyFromActive: true,
      policy: escalation.policy,
      now,
    }
  }
  const changed = await applyTableMemberOutcome(
    GEMINI_OAUTH_MEMBERS,
    id,
    toPoolOutcome(outcome, effectiveMsg),
    outcome.kind === 'success' ? null : effectiveMsg,
    tableOpts,
  )
  if (changed && outcome.kind === 'auth_invalid') {
    // A dead grant must not be served from the token cache; the recovery probe refreshes it.
    await query(
      `UPDATE gemini_oauth_accounts SET access_expires_at = NOW(), updated_at = NOW()
        WHERE id = $1 AND cooldown_reason = 'auth'`,
      [id],
    )
  }
}
