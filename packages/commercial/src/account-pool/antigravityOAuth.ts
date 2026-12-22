import { sleep as kernelSleep } from '@openclaude/kernel'
/**
 * Google AI subscription accounts (consumer OAuth) behind the Antigravity
 * relay (OCV5-415 P2). Storage: gemini_oauth_accounts (0307).
 *
 * Two kinds of access token come out of one stored refresh token:
 *   - full scope (cloud-platform, …): only the relay uses it, injected into
 *     each forwarded `/v1internal:*` call. Cached encrypted in the row.
 *   - limited scope (openid + userinfo): handed to the CLI in the user
 *     container. The CLI's startup eligibility check reads userinfo directly
 *     from Google, so it needs a real token, but this one cannot call Cloud
 *     Code or any other API, and the CLI never sees a refresh token.
 * Both are minted with the official CLI's installed-app client.
 */
import type { Pool, PoolClient } from 'pg'
import { type Dispatcher, request } from 'undici'
import { decryptToBuffer, encrypt } from '../crypto/aead.js'
import { loadKmsKey, zeroBuffer } from '../crypto/keys.js'
import { getPool } from '../db/index.js'
import { recordPoolEvent } from './policy/events.js'
import {
  type AntigravityEgressDispatcher,
  AntigravityEgressError,
  resolveAntigravityAccountEgressDispatcher,
} from './antigravityEgress.js'
import { directEgressDispatcher } from './egressDispatcher.js'

export const ANTIGRAVITY_OAUTH_CLIENT_ID =
  '1071006060591-tmhssin2h21lcre235vtolojh4g403ep.apps.googleusercontent.com'
export const ANTIGRAVITY_OAUTH_TOKEN_ENDPOINT = 'https://oauth2.googleapis.com/token'
export const ANTIGRAVITY_OAUTH_AUTH_ENDPOINT = 'https://accounts.google.com/o/oauth2/auth'
export const ANTIGRAVITY_OAUTH_REDIRECT_URI = 'https://antigravity.google/oauth-callback'
/** Keep in sync with ANTIGRAVITY_QUOTA_USER_AGENT in antigravityQuota.ts (avoid circular import). */
export const ANTIGRAVITY_OAUTH_USER_AGENT =
  'antigravity/cli/1.5.29 (aidev_client; os_type=linux; arch=amd64; cl=1041714785; auth_method=consumer)'
export const ANTIGRAVITY_OAUTH_SCOPES = [
  'https://www.googleapis.com/auth/cloud-platform',
  'https://www.googleapis.com/auth/userinfo.email',
  'https://www.googleapis.com/auth/userinfo.profile',
  'https://www.googleapis.com/auth/cclog',
  'https://www.googleapis.com/auth/experimentsandconfigs',
  'https://www.googleapis.com/auth/aicode',
  'openid',
] as const
export const ANTIGRAVITY_LIMITED_SCOPES = [
  'openid',
  'https://www.googleapis.com/auth/userinfo.email',
  'https://www.googleapis.com/auth/userinfo.profile',
] as const
const REFRESH_SKEW_MS = 5 * 60_000
/** Limited tokens are minted per turn; reuse one while it has this much left. */
const LIMITED_MIN_REMAINING_MS = 20 * 60_000
/** If a proactive limited-token refresh hits a transient network blip, reuse cached token while >=2m left. */
const LIMITED_FALLBACK_MIN_REMAINING_MS = 2 * 60_000
const DEFAULT_REFRESH_MAX_ATTEMPTS = 3
const DEFAULT_OAUTH_ATTEMPT_TIMEOUT_MS = 8_000
const DEFAULT_REFRESH_RETRY_BASE_MS = 250

export class AntigravityOAuthError extends Error {
  readonly statusCode: number
  readonly oauthCode: string | null
  /** invalid_grant / invalid_client: the stored grant is unusable until re-auth. */
  readonly authInvalid: boolean

  constructor(statusCode: number, oauthCode: string | null) {
    super(`ANTIGRAVITY_OAUTH_FAILED:${statusCode}${oauthCode ? `:${oauthCode}` : ''}`)
    this.name = 'AntigravityOAuthError'
    this.statusCode = statusCode
    this.oauthCode = oauthCode
    this.authInvalid =
      oauthCode === 'invalid_grant' || oauthCode === 'invalid_client' || statusCode === 401
  }
}

export interface AntigravityTokenGrant {
  accessToken: string
  expiresAt: Date
  idToken: string | null
  refreshToken: string | null
}

export interface AntigravityOAuthDeps {
  clientSecret: string
  requestFn?: typeof request
  dispatcher?: Dispatcher
  accountId?: bigint | string
  resolveDispatcher?: (
    accountId: bigint | string,
  ) => Promise<
    Pick<AntigravityEgressDispatcher, 'dispatcher'> &
      Partial<Pick<AntigravityEgressDispatcher, 'acceptLanguage'>>
  >
  acceptLanguage?: string
  userAgent?: string
  now?: () => number
  /** Max attempts for idempotent refresh_token grants (default 3). */
  maxAttempts?: number
  /** Per-attempt timeout in ms for OAuth token HTTP calls (default 8_000; <=0 disables). */
  attemptTimeoutMs?: number
  /** Injectable sleep between retry attempts (tests override to 0ms). */
  sleepFn?: (ms: number) => Promise<void>
}

export function isTransientOAuthRefreshError(err: unknown): boolean {
  if (err instanceof AntigravityEgressError) return false
  if (err instanceof AntigravityOAuthError) {
    if (err.authInvalid) return false
    return err.statusCode === 408 || err.statusCode === 429 || err.statusCode >= 500
  }
  if (!(err instanceof Error)) return false
  if (err instanceof SyntaxError || err.message === 'ANTIGRAVITY_OAUTH_INVALID_RESPONSE') {
    return false
  }
  return true
}

function defaultSleep(ms: number): Promise<void> {
  return kernelSleep(ms, { unref: true })
}

async function postToken(
  deps: AntigravityOAuthDeps,
  form: Record<string, string>,
): Promise<AntigravityTokenGrant> {
  const now = deps.now ?? Date.now
  const timeoutMs = deps.attemptTimeoutMs ?? DEFAULT_OAUTH_ATTEMPT_TIMEOUT_MS
  const ac = timeoutMs > 0 ? new AbortController() : null
  let timedOut = false
  const timer =
    ac !== null
      ? setTimeout(() => {
          timedOut = true
          ac.abort(
            Object.assign(new Error(`ANTIGRAVITY_OAUTH_TIMEOUT:${timeoutMs}ms`), {
              code: 'ANTIGRAVITY_OAUTH_TIMEOUT',
            }),
          )
        }, timeoutMs)
      : null
  let response: Awaited<ReturnType<typeof request>>
  let raw: string
  try {
    response = await (deps.requestFn ?? request)(ANTIGRAVITY_OAUTH_TOKEN_ENDPOINT, {
      method: 'POST',
      dispatcher: deps.dispatcher ?? directEgressDispatcher(),
      headers: {
        'content-type': 'application/x-www-form-urlencoded',
        accept: 'application/json',
        'user-agent': deps.userAgent ?? ANTIGRAVITY_OAUTH_USER_AGENT,
        'accept-language': deps.acceptLanguage ?? 'en-US,en;q=0.9',
      },
      body: new URLSearchParams({
        ...form,
        client_id: ANTIGRAVITY_OAUTH_CLIENT_ID,
        client_secret: deps.clientSecret,
      }).toString(),
      ...(timeoutMs > 0
        ? { headersTimeout: timeoutMs, bodyTimeout: timeoutMs, signal: ac!.signal }
        : {}),
    })
    raw = await response.body.text()
  } catch (err) {
    if (timedOut) {
      const reason = ac?.signal.reason
      if (reason instanceof Error) throw reason
      throw Object.assign(new Error(`ANTIGRAVITY_OAUTH_TIMEOUT:${timeoutMs}ms`), {
        code: 'ANTIGRAVITY_OAUTH_TIMEOUT',
        cause: err,
      })
    }
    throw err
  } finally {
    if (timer !== null) clearTimeout(timer)
  }
  if (response.statusCode < 200 || response.statusCode >= 300) {
    let oauthCode: string | null = null
    try {
      const body = JSON.parse(raw) as Record<string, unknown>
      if (typeof body.error === 'string') oauthCode = body.error.slice(0, 64)
    } catch {
      /* non-JSON error body */
    }
    throw new AntigravityOAuthError(response.statusCode, oauthCode)
  }
  const body = JSON.parse(raw) as Record<string, unknown>
  if (typeof body.access_token !== 'string' || body.access_token.length === 0) {
    throw new Error('ANTIGRAVITY_OAUTH_INVALID_RESPONSE')
  }
  const expiresIn =
    typeof body.expires_in === 'number' && Number.isFinite(body.expires_in)
      ? Math.max(60, Math.floor(body.expires_in))
      : 3600
  return {
    accessToken: body.access_token,
    expiresAt: new Date(now() + expiresIn * 1000),
    idToken: typeof body.id_token === 'string' && body.id_token ? body.id_token : null,
    refreshToken:
      typeof body.refresh_token === 'string' && body.refresh_token ? body.refresh_token : null,
  }
}

/** Authorization-code exchange for the admin onboarding flow (PKCE). */
export function exchangeAntigravityAuthCode(
  deps: AntigravityOAuthDeps,
  args: { code: string; codeVerifier: string },
): Promise<AntigravityTokenGrant> {
  return postToken(deps, {
    grant_type: 'authorization_code',
    code: args.code,
    code_verifier: args.codeVerifier,
    redirect_uri: ANTIGRAVITY_OAUTH_REDIRECT_URI,
  })
}

export async function refreshAntigravityGrant(
  deps: AntigravityOAuthDeps,
  refreshToken: string,
  scopes?: readonly string[],
): Promise<AntigravityTokenGrant> {
  let effectiveDeps: AntigravityOAuthDeps = deps
  if (!deps.dispatcher && deps.accountId !== undefined) {
    const resolved = await (deps.resolveDispatcher ?? resolveAntigravityAccountEgressDispatcher)(
      deps.accountId,
    )
    effectiveDeps = {
      ...deps,
      dispatcher: resolved.dispatcher,
      acceptLanguage: deps.acceptLanguage ?? resolved.acceptLanguage,
    }
  }
  const maxAttempts = Math.max(
    1,
    Math.floor(effectiveDeps.maxAttempts ?? DEFAULT_REFRESH_MAX_ATTEMPTS),
  )
  const sleep = effectiveDeps.sleepFn ?? defaultSleep
  const form: Record<string, string> = {
    grant_type: 'refresh_token',
    refresh_token: refreshToken,
    ...(scopes ? { scope: scopes.join(' ') } : {}),
  }
  let lastErr: unknown
  for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
    try {
      return await postToken(effectiveDeps, form)
    } catch (err) {
      lastErr = err
      if (attempt >= maxAttempts || !isTransientOAuthRefreshError(err)) {
        throw err
      }
      await sleep(DEFAULT_REFRESH_RETRY_BASE_MS * attempt)
    }
  }
  throw lastErr
}

export async function refreshAntigravityToken(
  accountId: bigint | string,
  refreshToken: string,
  deps: AntigravityOAuthDeps,
  scopes?: readonly string[],
): Promise<AntigravityTokenGrant> {
  return refreshAntigravityGrant({ ...deps, accountId }, refreshToken, scopes)
}

/** Google account email for an access token (userinfo scope). */
export async function fetchAntigravityAccountEmail(
  deps: Pick<AntigravityOAuthDeps, 'requestFn' | 'dispatcher' | 'acceptLanguage' | 'userAgent'>,
  accessToken: string,
): Promise<string> {
  const response = await (deps.requestFn ?? request)(
    'https://www.googleapis.com/oauth2/v2/userinfo',
    {
      method: 'GET',
      dispatcher: deps.dispatcher ?? directEgressDispatcher(),
      headers: {
        authorization: `Bearer ${accessToken}`,
        accept: 'application/json',
        'user-agent': deps.userAgent ?? ANTIGRAVITY_OAUTH_USER_AGENT,
        'accept-language': deps.acceptLanguage ?? 'en-US,en;q=0.9',
      },
    },
  )
  const raw = await response.body.text()
  if (response.statusCode !== 200) throw new AntigravityOAuthError(response.statusCode, null)
  const body = JSON.parse(raw) as Record<string, unknown>
  if (typeof body.email !== 'string' || !body.email.includes('@') || body.verified_email !== true) {
    throw new Error('ANTIGRAVITY_ACCOUNT_EMAIL_UNVERIFIED')
  }
  return body.email.toLowerCase()
}

export interface AntigravityAccountInsert {
  label: string
  email: string
  refreshToken: string
  accessToken?: string | null
  accessExpiresAt?: Date | null
}

/** Insert or re-authorize (same email) an account. Returns its id. */
export async function upsertAntigravityAccount(
  account: AntigravityAccountInsert,
  deps: { pool?: Pick<Pool, 'query'>; keyFn?: () => Buffer } = {},
): Promise<bigint> {
  const key = (deps.keyFn ?? loadKmsKey)()
  try {
    const refresh = encrypt(account.refreshToken, key)
    const access = account.accessToken ? encrypt(account.accessToken, key) : null
    const res = await (deps.pool ?? getPool()).query<{ id: string }>(
      `INSERT INTO gemini_oauth_accounts
         (label, email, refresh_token_enc, refresh_token_nonce,
          access_token_enc, access_token_nonce, access_expires_at)
       VALUES ($1, $2, $3, $4, $5, $6, $7)
       ON CONFLICT (email) DO UPDATE SET
         refresh_token_enc = EXCLUDED.refresh_token_enc,
         refresh_token_nonce = EXCLUDED.refresh_token_nonce,
         access_token_enc = EXCLUDED.access_token_enc,
         access_token_nonce = EXCLUDED.access_token_nonce,
         access_expires_at = EXCLUDED.access_expires_at,
         -- Re-authorization clears automatic cooldowns, never an admin disable.
         status = CASE WHEN gemini_oauth_accounts.disabled_by = 'admin'
                       THEN gemini_oauth_accounts.status ELSE 'active' END,
         cooldown_until = NULL, cooldown_reason = NULL, backoff_level = 0,
         next_probe_at = NULL, last_error = NULL, updated_at = NOW()
       RETURNING id::text AS id`,
      [
        account.label,
        account.email.toLowerCase(),
        refresh.ciphertext,
        refresh.nonce,
        access?.ciphertext ?? null,
        access?.nonce ?? null,
        access ? (account.accessExpiresAt ?? null) : null,
      ],
    )
    const id = BigInt(res.rows[0]!.id)
    if (!deps.pool) {
      await recordPoolEvent({
        service: 'gemini',
        memberKind: 'account',
        memberId: id.toString(),
        outcome: 'admin_reauth',
        fromStatus: null,
        toStatus: 'active',
        reason: null,
        until: null,
      })
    }
    return id
  } finally {
    zeroBuffer(key)
  }
}

interface SecretRow {
  refresh_token_enc: Buffer
  refresh_token_nonce: Buffer
  access_token_enc: Buffer | null
  access_token_nonce: Buffer | null
  access_expires_at: Date | null
}

export type AntigravityAuthFailureSink = (
  accountId: bigint,
  err: AntigravityOAuthError,
) => Promise<void>

interface FreshTokenInflightEntry {
  promise: Promise<Buffer>
  waiters: number
}

const freshTokenInflight = new Map<string, FreshTokenInflightEntry>()

function makePoolQueryFn(pool: Pick<Pool, 'connect'> & Partial<Pick<Pool, 'query'>>) {
  return async (text: string, params?: readonly unknown[]) => {
    if (typeof pool.query === 'function') {
      return pool.query(text, params as unknown[])
    }
    const client = (await pool.connect()) as PoolClient
    try {
      return await client.query(text, params as unknown[])
    } finally {
      client.release()
    }
  }
}

/**
 * Full-scope access token for relay injection. Coalesces concurrent callers
 * in-process via singleflight, checks/reads DB in a short transaction with no
 * connection held across the outbound OAuth HTTP refresh, and persists the
 * refreshed grant in a short advisory-locked transaction with a freshness recheck.
 * Caller must `.fill(0)`.
 */
export async function getFreshAntigravityAccessToken(
  accountId: bigint,
  deps: AntigravityOAuthDeps & {
    pool?: Pick<Pool, 'connect'>
    keyFn?: () => Buffer
    onAuthFailure?: AntigravityAuthFailureSink
  },
): Promise<Buffer> {
  const cacheKey = accountId.toString()
  let entry = freshTokenInflight.get(cacheKey)
  if (!entry) {
    const rawPromise = getFreshAntigravityAccessTokenInner(accountId, deps)
    const created: FreshTokenInflightEntry = { promise: rawPromise, waiters: 0 }
    entry = created
    freshTokenInflight.set(cacheKey, created)
    // Evict immediately on settlement so subsequent callers start fresh; existing
    // waiters keep their reference until the last waiter clones and zeroes it.
    rawPromise.then(
      () => {
        if (freshTokenInflight.get(cacheKey) === created) freshTokenInflight.delete(cacheKey)
      },
      () => {
        if (freshTokenInflight.get(cacheKey) === created) freshTokenInflight.delete(cacheKey)
      },
    )
  }
  entry.waiters += 1
  let shared: Buffer | null = null
  try {
    shared = await entry.promise
    return Buffer.from(shared)
  } finally {
    entry.waiters -= 1
    if (entry.waiters === 0) {
      if (freshTokenInflight.get(cacheKey) === entry) {
        freshTokenInflight.delete(cacheKey)
      }
      if (shared) zeroBuffer(shared)
    }
  }
}

async function getFreshAntigravityAccessTokenInner(
  accountId: bigint,
  deps: AntigravityOAuthDeps & {
    pool?: Pick<Pool, 'connect'>
    keyFn?: () => Buffer
    onAuthFailure?: AntigravityAuthFailureSink
  },
): Promise<Buffer> {
  const now = deps.now ?? Date.now
  const cacheKey = accountId.toString()
  const pool = deps.pool ?? getPool()
  // Key first: a throw here must not strand a checked-out client (pool.end() would wait forever).
  const key = (deps.keyFn ?? loadKmsKey)()
  let refresh: Buffer | null = null
  try {
    // 1. Short read transaction: return cached token if still fresh; otherwise
    //    decrypt refresh_token and release the PG client BEFORE any HTTP I/O.
    const readClient = (await pool.connect()) as PoolClient
    try {
      await readClient.query('BEGIN')
      const res = await readClient.query<SecretRow>(
        `SELECT refresh_token_enc, refresh_token_nonce, access_token_enc, access_token_nonce, access_expires_at
           FROM gemini_oauth_accounts WHERE id = $1`,
        [cacheKey],
      )
      const row = res.rows[0]
      if (!row) throw new Error('ANTIGRAVITY_ACCOUNT_NOT_FOUND')
      if (
        row.access_token_enc &&
        row.access_token_nonce &&
        row.access_expires_at &&
        row.access_expires_at.getTime() > now() + REFRESH_SKEW_MS
      ) {
        const token = decryptToBuffer(row.access_token_enc, row.access_token_nonce, key)
        await readClient.query('COMMIT')
        return token
      }
      refresh = decryptToBuffer(row.refresh_token_enc, row.refresh_token_nonce, key)
      await readClient.query('COMMIT')
    } catch (err) {
      await readClient.query('ROLLBACK').catch(() => {})
      throw err
    } finally {
      readClient.release()
    }

    // 2. Outbound OAuth HTTP refresh with NO PG client or transaction held.
    let grant: AntigravityTokenGrant
    try {
      let resolvedDispatcher = deps.dispatcher
      let resolvedAcceptLanguage: string | undefined
      if (!resolvedDispatcher) {
        const queryFn = makePoolQueryFn(pool)
        const resolved = await (
          deps.resolveDispatcher ??
          ((id: bigint | string) =>
            resolveAntigravityAccountEgressDispatcher(id, {
              queryFn,
              keyFn: () => Buffer.from(key),
            }))
        )(accountId)
        resolvedDispatcher = resolved.dispatcher
        resolvedAcceptLanguage = resolved.acceptLanguage
      }
      grant = await refreshAntigravityGrant(
        {
          ...deps,
          dispatcher: resolvedDispatcher,
          acceptLanguage: deps.acceptLanguage ?? resolvedAcceptLanguage,
        },
        refresh.toString('utf8'),
      )
    } catch (err) {
      if (err instanceof AntigravityOAuthError && err.authInvalid && deps.onAuthFailure) {
        await deps.onAuthFailure(accountId, err).catch(() => {})
      }
      throw err
    }

    // 3. Short advisory-locked write transaction: recheck DB so a fresher
    //    token persisted concurrently by another process is not overwritten.
    const writeClient = (await pool.connect()) as PoolClient
    try {
      await writeClient.query('BEGIN')
      await writeClient.query('SELECT pg_advisory_xact_lock(hashtextextended($1, 0))', [
        `antigravity-oauth:${accountId}`,
      ])
      const latestRes = await writeClient.query<SecretRow>(
        `SELECT refresh_token_enc, refresh_token_nonce, access_token_enc, access_token_nonce, access_expires_at
           FROM gemini_oauth_accounts WHERE id = $1`,
        [cacheKey],
      )
      const latest = latestRes.rows[0]
      if (!latest) throw new Error('ANTIGRAVITY_ACCOUNT_NOT_FOUND')
      if (
        latest.access_token_enc &&
        latest.access_token_nonce &&
        latest.access_expires_at &&
        latest.access_expires_at.getTime() > now() + REFRESH_SKEW_MS &&
        latest.access_expires_at.getTime() >= grant.expiresAt.getTime()
      ) {
        const token = decryptToBuffer(latest.access_token_enc, latest.access_token_nonce, key)
        await writeClient.query('COMMIT')
        return token
      }
      const access = encrypt(grant.accessToken, key)
      const rotated = grant.refreshToken ? encrypt(grant.refreshToken, key) : null
      await writeClient.query(
        `UPDATE gemini_oauth_accounts SET
           access_token_enc = $2, access_token_nonce = $3, access_expires_at = $4,
           refresh_token_enc = COALESCE($5, refresh_token_enc),
           refresh_token_nonce = COALESCE($6, refresh_token_nonce),
           updated_at = NOW()
         WHERE id = $1`,
        [
          cacheKey,
          access.ciphertext,
          access.nonce,
          grant.expiresAt,
          rotated?.ciphertext ?? null,
          rotated?.nonce ?? null,
        ],
      )
      await writeClient.query('COMMIT')
      return Buffer.from(grant.accessToken, 'utf8')
    } catch (err) {
      await writeClient.query('ROLLBACK').catch(() => {})
      throw err
    } finally {
      writeClient.release()
    }
  } finally {
    refresh?.fill(0)
    zeroBuffer(key)
  }
}

export interface AntigravityLimitedToken {
  accessToken: string
  expiresAt: Date
  idToken: string | null
}

const limitedCache = new Map<string, AntigravityLimitedToken>()

/**
 * openid/userinfo-only token for the CLI token file. Cached in process memory
 * per account while it has ≥20 min left (a turn's eligibility check happens
 * at CLI start).
 */
export async function mintAntigravityLimitedToken(
  accountId: bigint,
  deps: AntigravityOAuthDeps & {
    pool?: Pick<Pool, 'query'>
    keyFn?: () => Buffer
    onAuthFailure?: AntigravityAuthFailureSink
  },
): Promise<AntigravityLimitedToken> {
  const now = deps.now ?? Date.now
  const cacheKey = accountId.toString()
  const cached = limitedCache.get(cacheKey)
  if (cached && cached.expiresAt.getTime() - now() >= LIMITED_MIN_REMAINING_MS) return cached
  const res = await (deps.pool ?? getPool()).query<SecretRow>(
    `SELECT refresh_token_enc, refresh_token_nonce, access_token_enc, access_token_nonce, access_expires_at
       FROM gemini_oauth_accounts WHERE id = $1`,
    [cacheKey],
  )
  const row = res.rows[0]
  if (!row) throw new Error('ANTIGRAVITY_ACCOUNT_NOT_FOUND')
  const key = (deps.keyFn ?? loadKmsKey)()
  let refresh: Buffer | null = null
  try {
    refresh = decryptToBuffer(row.refresh_token_enc, row.refresh_token_nonce, key)
    let grant: AntigravityTokenGrant
    try {
      let resolvedDispatcher = deps.dispatcher
      let resolvedAcceptLanguage: string | undefined
      if (!resolvedDispatcher) {
        const resolved = await (
          deps.resolveDispatcher ??
          ((id: bigint | string) =>
            resolveAntigravityAccountEgressDispatcher(id, {
              queryFn: (text, params) =>
                (deps.pool ?? getPool()).query(text, params as unknown[]),
              keyFn: () => Buffer.from(key),
            }))
        )(accountId)
        resolvedDispatcher = resolved.dispatcher
        resolvedAcceptLanguage = resolved.acceptLanguage
      }
      grant = await refreshAntigravityGrant(
        {
          ...deps,
          dispatcher: resolvedDispatcher,
          acceptLanguage: deps.acceptLanguage ?? resolvedAcceptLanguage,
        },
        refresh.toString('utf8'),
        ANTIGRAVITY_LIMITED_SCOPES,
      )
    } catch (err) {
      if (err instanceof AntigravityOAuthError && err.authInvalid) {
        limitedCache.delete(cacheKey)
        if (deps.onAuthFailure) {
          await deps.onAuthFailure(accountId, err).catch(() => {})
        }
        throw err
      }
      if (
        cached &&
        isTransientOAuthRefreshError(err) &&
        cached.expiresAt.getTime() - now() >= LIMITED_FALLBACK_MIN_REMAINING_MS
      ) {
        return cached
      }
      throw err
    }
    const minted: AntigravityLimitedToken = {
      accessToken: grant.accessToken,
      expiresAt: grant.expiresAt,
      idToken: grant.idToken,
    }
    limitedCache.set(cacheKey, minted)
    return minted
  } finally {
    refresh?.fill(0)
    zeroBuffer(key)
  }
}

export function _resetAntigravityLimitedCacheForTests(): void {
  limitedCache.clear()
}
