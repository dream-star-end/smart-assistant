/**
 * OCV5-424 — Antigravity (Google AI subscription) usage quota for the admin
 * 服务池 page. Read-only: loadCodeAssist (→ project) then
 * v1internal:retrieveUserQuotaSummary, with the account's own access token.
 * Each account has groups (e.g. "Gemini Models", "Claude and GPT models"),
 * each with a 5-hour and a weekly bucket { remainingFraction, resetTime }.
 * Cached in memory per account (10 min) so the admin page never hammers
 * Google; never on the chat path. No token is logged or returned.
 */
import { type Dispatcher, request } from 'undici'
import { query } from '../db/queries.js'
import {
  type AntigravityEgressDispatcher,
  AntigravityEgressError,
  resolveAntigravityAccountEgressDispatcher,
} from './antigravityEgress.js'
import { getFreshAntigravityAccessToken } from './antigravityOAuth.js'

export const ANTIGRAVITY_QUOTA_BASE_URL = 'https://daily-cloudcode-pa.googleapis.com'
export const ANTIGRAVITY_QUOTA_TTL_MS = 10 * 60 * 1000
/**
 * Google only returns the current tier and project to the Antigravity client:
 * without this user-agent loadCodeAssist answers allowedTiers/ineligibleTiers
 * only (no project), so the quota call cannot be made. Matches the pinned CLI.
 */
export const ANTIGRAVITY_QUOTA_USER_AGENT =
  'antigravity/cli/1.6.4 (aidev_client; os_type=linux; arch=amd64; cl=1051926885; auth_method=consumer)'
const TIMEOUT_MS = 8_000

export interface QuotaWindow {
  /** e.g. "Gemini · 5 小时". */
  label: string
  /** 0–100, used share; null when the bucket gives no fraction. */
  usedPct: number | null
  resetsAt: string | null
}

export interface MemberQuota {
  windows: QuotaWindow[]
  updatedAt: string | null
  /** Why there is no (or partial) data; shown instead of an empty cell. */
  note: string | null
  paidTier?: string | null
  tierUpdatedAt?: string | null
}

interface Bucket {
  bucketId?: string
  window?: string
  remainingFraction?: number
  resetTime?: string
}
interface Group {
  displayName?: string
  buckets?: Bucket[]
}

const WINDOW_LABEL: Record<string, string> = { '5h': '5 小时', weekly: '每周' }

function groupLabel(name: string | undefined): string {
  if (!name) return '额度'
  if (/gemini/i.test(name)) return 'Gemini'
  if (/claude|gpt/i.test(name)) return 'Claude/GPT'
  return name
}

/** Pure: retrieveUserQuotaSummary body → windows (unit-tested). */
export function parseQuotaSummary(body: unknown): QuotaWindow[] {
  const groups = (body as { groups?: Group[] } | null)?.groups
  if (!Array.isArray(groups)) return []
  const out: QuotaWindow[] = []
  for (const g of groups) {
    for (const b of Array.isArray(g.buckets) ? g.buckets : []) {
      const frac =
        typeof b.remainingFraction === 'number' && Number.isFinite(b.remainingFraction)
          ? b.remainingFraction
          : null
      out.push({
        label: `${groupLabel(g.displayName)} · ${WINDOW_LABEL[b.window ?? ''] ?? b.window ?? b.bucketId ?? '窗口'}`,
        usedPct:
          frac === null ? null : Math.max(0, Math.min(100, Math.round((1 - frac) * 1000) / 10)),
        resetsAt: typeof b.resetTime === 'string' ? b.resetTime : null,
      })
    }
  }
  return out
}

export type AntigravityModelAvailability = Record<
  string,
  { remainingFraction: number | null; resetTime: string | null; observedAtMs?: number }
>

export async function saveAntigravityMetadata(
  accountId: string,
  paidTier: string | null,
  models: AntigravityModelAvailability | null,
): Promise<void> {
  await query(
    `UPDATE gemini_oauth_accounts SET paid_tier=$2, tier_updated_at=NOW(),
    available_models=COALESCE($3::jsonb, available_models), updated_at=NOW() WHERE id=$1`,
    [accountId, paidTier, models === null ? null : JSON.stringify(models)],
  )
}

export interface AntigravityQuotaDeps {
  clientSecret: () => string
  freshToken?: (accountId: bigint) => Promise<Buffer>
  post?: (path: string, token: string, body: unknown) => Promise<{ status: number; json: unknown }>
  dispatcher?: Dispatcher
  resolveDispatcher?: (
    accountId: bigint | string,
  ) => Promise<
    Pick<AntigravityEgressDispatcher, 'dispatcher'> &
      Partial<Pick<AntigravityEgressDispatcher, 'acceptLanguage'>>
  >
  requestFn?: typeof request
  now?: () => number
  saveMetadata?: typeof saveAntigravityMetadata
}

const cache = new Map<string, { at: number; value: MemberQuota }>()

/** Tests only. */
export function _resetAntigravityQuotaCacheForTest(): void {
  cache.clear()
}

async function defaultPost(
  path: string,
  token: string,
  body: unknown,
  dispatcher: Dispatcher,
  requestFn: typeof request = request,
  acceptLanguage?: string,
): Promise<{ status: number; json: unknown }> {
  const res = await requestFn(`${ANTIGRAVITY_QUOTA_BASE_URL}${path}`, {
    method: 'POST',
    dispatcher,
    headers: {
      authorization: `Bearer ${token}`,
      'content-type': 'application/json',
      accept: 'application/json',
      'user-agent': ANTIGRAVITY_QUOTA_USER_AGENT,
      'accept-language': acceptLanguage ?? 'en-US,en;q=0.9',
    },
    body: JSON.stringify(body),
    headersTimeout: TIMEOUT_MS,
    bodyTimeout: TIMEOUT_MS,
  })
  const text = await res.body.text()
  let json: unknown = null
  try {
    json = JSON.parse(text)
  } catch {
    /* non-JSON error body */
  }
  return { status: res.statusCode, json }
}

const LOAD_CODE_ASSIST = '/v1internal:loadCodeAssist'
const FETCH_AVAILABLE_MODELS = '/v1internal:fetchAvailableModels'
const eligibilityRequest = () => ({ metadata: { ideType: 'ANTIGRAVITY' } })

export const ANTIGRAVITY_ELIGIBILITY_PROBE_ID = 'loadCodeAssist+fetchAvailableModels'

export type AntigravityEligibilityProbeResult =
  | {
      status: 'eligible'
      probe: typeof ANTIGRAVITY_ELIGIBILITY_PROBE_ID
      project: string
      modelCount: number
    }
  | {
      status: 401 | 403
      probe: 'loadCodeAssist' | 'fetchAvailableModels'
      reason: string
    }
  | {
      status: 'denied'
      probe: 'loadCodeAssist' | 'fetchAvailableModels'
      reason: string
    }
  | {
      status: 'unknown'
      probe: 'loadCodeAssist' | 'fetchAvailableModels'
      reason: string
    }

function projectOf(json: unknown): string | null {
  const p = (json as { cloudaicompanionProject?: string | { id?: string } } | null)?.cloudaicompanionProject
  const id = typeof p === 'string' ? p : p?.id
  return typeof id === 'string' && id.trim() ? id : null
}

function collectReasonSignals(input: unknown, depth = 0): string {
  if (input === null || input === undefined || depth > 4) return ''
  if (typeof input === 'string') return input.slice(0, 1024)
  if (Array.isArray(input)) {
    return input
      .slice(0, 12)
      .map((item) => collectReasonSignals(item, depth + 1))
      .filter(Boolean)
      .join(' ')
      .slice(0, 2048)
  }
  if (typeof input === 'object') {
    const rec = input as Record<string, unknown>
    const parts: string[] = []
    for (const key of [
      'reason',
      'reasonCode',
      'reasonMessage',
      'status',
      'message',
      'validationUrl',
      'error',
      'details',
      'ineligibleTiers',
    ]) {
      if (key in rec) {
        const val = key === 'validationUrl' && typeof rec[key] === 'string' && rec[key].trim()
          ? 'VALIDATION_REQUIRED'
          : collectReasonSignals(rec[key], depth + 1)
        if (val) parts.push(val)
      }
    }
    return parts.join(' ').slice(0, 2048)
  }
  return ''
}

/**
 * Extract a credential-free, allowlisted uppercase reason tag from an upstream
 * Antigravity error payload (JSON object or raw text). Never echoes raw provider
 * prose, URLs, emails, or tokens.
 */
export function extractSanitizedAntigravityReason(bodyOrJson: unknown, status?: number): string {
  let parsed: unknown = bodyOrJson
  if (typeof bodyOrJson === 'string') {
    const trimmed = bodyOrJson.trim()
    if (trimmed.startsWith('{') || trimmed.startsWith('[')) {
      try {
        parsed = JSON.parse(trimmed)
      } catch {
        parsed = trimmed
      }
    }
  }
  const signals = collectReasonSignals(parsed)
  if (/\bVALIDATION_REQUIRED\b|\bverify your account\b|\baccount verification\b/i.test(signals)) {
    return 'VALIDATION_REQUIRED'
  }
  if (/\bACCOUNT_(?:DISABLED|SUSPENDED|RESTRICTED)\b|\baccount\b.*\bdisabled\b|\bsuspended\b/i.test(signals)) {
    return 'ACCOUNT_DISABLED'
  }
  if (/(?:^|[^A-Za-z])(?:INELIGIBLE|NOT_ELIGIBLE)(?:_[A-Za-z0-9]+)?\b|\beligibility\b/i.test(signals)) {
    return 'INELIGIBLE_TIER'
  }
  if (/\bUNSUPPORTED_REGION\b|\bGEO_RESTRICTED\b|\bregion\b.*\b(?:not supported|restricted|unavailable)\b|\blocation\b.*\bnot supported\b/i.test(signals)) {
    return 'UNSUPPORTED_REGION'
  }
  if (/\bINVALID_GRANT\b/i.test(signals)) {
    return 'INVALID_GRANT'
  }
  if (/\bUNAUTHENTICATED\b|\bTOKEN_EXPIRED\b/i.test(signals)) {
    return 'UNAUTHENTICATED'
  }
  if (/\bPERMISSION_DENIED\b|\bFORBIDDEN\b/i.test(signals)) {
    return 'PERMISSION_DENIED'
  }
  if (status === 403) return 'PERMISSION_DENIED'
  if (status === 401) return 'UNAUTHENTICATED'
  return 'UNKNOWN'
}

function detectLoadCodeAssistIneligibility(json: unknown): string | null {
  if (!json || typeof json !== 'object' || Array.isArray(json)) return null
  const rec = json as {
    validationUrl?: unknown
    currentTier?: { id?: unknown } | null
    paidTier?: { id?: unknown } | null
    ineligibleTiers?: unknown
  }
  if (typeof rec.validationUrl === 'string' && rec.validationUrl.trim().length > 0) {
    return 'VALIDATION_REQUIRED'
  }
  const hasActiveTier =
    (typeof rec.currentTier?.id === 'string' && rec.currentTier.id.trim().length > 0) ||
    (typeof rec.paidTier?.id === 'string' && rec.paidTier.id.trim().length > 0)
  if (Array.isArray(rec.ineligibleTiers) && rec.ineligibleTiers.length > 0 && !hasActiveTier) {
    return extractSanitizedAntigravityReason({ ineligibleTiers: rec.ineligibleTiers }, 403)
  }
  return null
}

function countUsableModels(json: unknown): number | null {
  const rawModels = (
    json as {
      models?: Record<string, { disabled?: boolean }>
    } | null
  )?.models
  if (!rawModels || typeof rawModels !== 'object' || Array.isArray(rawModels)) return null
  let usable = 0
  for (const [id, value] of Object.entries(rawModels)) {
    if (!/^[a-zA-Z0-9._-]{1,128}$/.test(id) || value?.disabled === true) continue
    usable += 1
  }
  return usable
}

/** The CLI's project belongs to the original account. Use the replacement's
 * own dispatcher and grant, never reuse the project in a quota-refused body. */
export async function loadAntigravityRelayProject(
  token: Buffer, dispatcher: Dispatcher, requestFn?: typeof request, acceptLanguage?: string,
): Promise<string | null> {
  const result = await defaultPost(
    LOAD_CODE_ASSIST, token.toString('utf8'), eligibilityRequest(), dispatcher, requestFn, acceptLanguage,
  )
  return result.status === 200 ? projectOf(result.json) : null
}

/**
 * Real Antigravity recovery probe (OCV5-1354):
 *   1. `loadCodeAssist` must return 200 with a Cloud AI Companion project and no
 *      account-level ineligibility / validation refusal.
 *   2. `fetchAvailableModels` for that project must return 200 with at least one
 *      non-disabled model (a working OAuth token or project stub alone never
 *      proves the account can actually serve Antigravity).
 */
export async function checkAntigravityEligibility(
  accountId: string,
  token: Buffer,
  post?: (id: string, path: string, token: string, body: unknown) => Promise<{ status: number; json: unknown }>,
): Promise<AntigravityEligibilityProbeResult> {
  const tok = token.toString('utf8')
  let call: (path: string, body: unknown) => Promise<{ status: number; json: unknown }>
  if (post) {
    call = (path, body) => post(accountId, path, tok, body)
  } else {
    const { dispatcher, acceptLanguage } = await resolveAntigravityAccountEgressDispatcher(BigInt(accountId))
    call = (path, body) => defaultPost(path, tok, body, dispatcher, request, acceptLanguage)
  }

  const lca = await call(LOAD_CODE_ASSIST, eligibilityRequest())
  if (lca.status === 403 || lca.status === 401) {
    return {
      status: lca.status,
      probe: 'loadCodeAssist',
      reason: extractSanitizedAntigravityReason(lca.json, lca.status),
    }
  }
  if (lca.status !== 200) {
    return { status: 'unknown', probe: 'loadCodeAssist', reason: `HTTP_${lca.status}` }
  }
  const lcaDenied = detectLoadCodeAssistIneligibility(lca.json)
  if (lcaDenied) {
    return { status: 'denied', probe: 'loadCodeAssist', reason: lcaDenied }
  }
  const project = projectOf(lca.json)
  if (!project) {
    return { status: 'unknown', probe: 'loadCodeAssist', reason: 'NO_PROJECT' }
  }

  const dir = await call(FETCH_AVAILABLE_MODELS, { project })
  if (dir.status === 403 || dir.status === 401) {
    return {
      status: dir.status,
      probe: 'fetchAvailableModels',
      reason: extractSanitizedAntigravityReason(dir.json, dir.status),
    }
  }
  if (dir.status !== 200) {
    return { status: 'unknown', probe: 'fetchAvailableModels', reason: `HTTP_${dir.status}` }
  }
  const modelCount = countUsableModels(dir.json)
  if (modelCount === null) {
    return { status: 'unknown', probe: 'fetchAvailableModels', reason: 'INVALID_MODELS_BODY' }
  }
  if (modelCount === 0) {
    return { status: 'denied', probe: 'fetchAvailableModels', reason: 'NO_USABLE_MODELS' }
  }
  return {
    status: 'eligible',
    probe: ANTIGRAVITY_ELIGIBILITY_PROBE_ID,
    project,
    modelCount,
  }
}

/** Quota for one account (cached); never throws — failures come back as a note. */
export async function antigravityAccountQuota(
  accountId: string,
  deps: AntigravityQuotaDeps,
): Promise<MemberQuota> {
  const now = (deps.now ?? Date.now)()
  const hit = cache.get(accountId)
  if (hit && now - hit.at < ANTIGRAVITY_QUOTA_TTL_MS) return hit.value
  const value = await fetchQuota(accountId, deps, now)
  // Keep the last good windows when a refresh fails (with the failure as the note).
  const kept =
    value.windows.length === 0 && hit && hit.value.windows.length > 0
      ? { ...hit.value, note: value.note }
      : value
  cache.set(accountId, { at: now, value: kept })
  return kept
}

async function fetchQuota(
  accountId: string,
  deps: AntigravityQuotaDeps,
  now: number,
): Promise<MemberQuota> {
  const secret = deps.clientSecret()
  if (!secret)
    return { windows: [], updatedAt: null, note: '未配置 Antigravity OAuth，无法读取额度' }
  let dispatcher: Dispatcher | undefined = deps.dispatcher
  let acceptLanguage: string | undefined
  const resolveEgress = async (): Promise<MemberQuota | null> => {
    if (dispatcher) return null
    try {
      const resolved = await (deps.resolveDispatcher ?? resolveAntigravityAccountEgressDispatcher)(
        BigInt(accountId),
      )
      dispatcher = resolved.dispatcher
      acceptLanguage = resolved.acceptLanguage
      return null
    } catch (err) {
      const detail = err instanceof AntigravityEgressError ? err.code : 'egress_unavailable'
      return { windows: [], updatedAt: null, note: `出口代理不可用（${detail}），读不到额度` }
    }
  }
  if (!deps.freshToken && !deps.post && !dispatcher) {
    const egressErr = await resolveEgress()
    if (egressErr) return egressErr
  }
  let token: string
  try {
    const buf = await (
      deps.freshToken ??
      ((id) =>
        getFreshAntigravityAccessToken(id, {
          clientSecret: secret,
          ...(dispatcher ? { dispatcher } : {}),
          ...(acceptLanguage ? { acceptLanguage } : {}),
          ...(deps.resolveDispatcher ? { resolveDispatcher: deps.resolveDispatcher } : {}),
        }))
    )(BigInt(accountId))
    token = buf.toString('utf8')
    buf.fill(0)
  } catch (err) {
    if (err instanceof AntigravityEgressError) {
      return { windows: [], updatedAt: null, note: `出口代理不可用（${err.code}），读不到额度` }
    }
    return {
      windows: [],
      updatedAt: null,
      note: '登录凭证无法刷新，读不到额度（账号处于认证冷却时由恢复探测处理）',
    }
  }
  if (!deps.post && !dispatcher) {
    const egressErr = await resolveEgress()
    if (egressErr) {
      token = ''
      return egressErr
    }
  }
  const post =
    deps.post ??
    ((path: string, tok: string, body: unknown) =>
      defaultPost(path, tok, body, dispatcher!, deps.requestFn, acceptLanguage))
  try {
    // A tier upgrade must be visible without restarting the process. Reload on
    // the existing ten-minute quota TTL, even when the project is unchanged.
    const lca = await post(LOAD_CODE_ASSIST, token, eligibilityRequest())
    const loaded = lca.json as { paidTier?: { id?: string } } | null
    const project = projectOf(lca.json)
    if (lca.status !== 200 || !project) {
      return {
        windows: [],
        updatedAt: null,
        note: `上游未返回项目信息（loadCodeAssist HTTP ${lca.status}），读不到额度`,
      }
    }
    const paidTier =
      typeof loaded?.paidTier?.id === 'string' ? loaded.paidTier.id.slice(0, 120) : null
    const directory = await post('/v1internal:fetchAvailableModels', token, { project }).catch(
      () => null,
    )
    const rawModels = (
      directory?.json as {
        models?: Record<
          string,
          { disabled?: boolean; quotaInfo?: { remainingFraction?: number; resetTime?: string } }
        >
      } | null
    )?.models
    let models: AntigravityModelAvailability | null = null
    if (
      directory?.status === 200 &&
      rawModels &&
      typeof rawModels === 'object' &&
      !Array.isArray(rawModels)
    ) {
      // A tier refresh can succeed while the directory fails. Persist the local
      // receipt time with the quota so COALESCE preserves their age together.
      const observedAtMs = (deps.now ?? Date.now)()
      models = {}
      for (const [id, value] of Object.entries(rawModels)) {
        if (!/^[a-zA-Z0-9._-]{1,128}$/.test(id) || value?.disabled === true) continue
        const q = value?.quotaInfo
        models[id] = {
          observedAtMs,
          remainingFraction:
            typeof q?.remainingFraction === 'number' && Number.isFinite(q.remainingFraction)
              ? q.remainingFraction
              : null,
          resetTime: typeof q?.resetTime === 'string' ? q.resetTime : null,
        }
      }
    }
    await (deps.saveMetadata ?? saveAntigravityMetadata)(accountId, paidTier, models)
    const q = await post('/v1internal:retrieveUserQuotaSummary', token, { project })
    if (q.status !== 200) {
      return { windows: [], updatedAt: null, note: `上游额度接口返回 HTTP ${q.status}` }
    }
    const windows = parseQuotaSummary(q.json)
    return {
      windows,
      paidTier,
      tierUpdatedAt: new Date(now).toISOString(),
      updatedAt: new Date(now).toISOString(),
      note: windows.length === 0 ? '上游额度接口没有返回任何窗口' : null,
    }
  } catch (err) {
    return {
      windows: [],
      updatedAt: null,
      note: `读取额度失败：${err instanceof Error ? err.message.slice(0, 80) : '网络错误'}`,
    }
  } finally {
    token = ''
  }
}
