/**
 * Antigravity Google AI subscription account egress resolution (OCV5-1117).
 *
 * - Legacy / unbound accounts (`egress_proxy_id IS NULL`) route through
 *   `directEgressDispatcher()` with zero IP jump.
 * - Proxy-bound accounts (`egress_proxy_id IS NOT NULL`) strictly fail-closed
 *   via `egress_proxies` using cache key `'ag:' + id` in `getDispatcherForAccount`
 *   so `gemini_oauth_accounts.id` never collides with `claude_accounts.id`,
 *   and NEVER fall back to direct egress when a bound proxy is disabled or broken.
 */

import type { Dispatcher } from 'undici'
import { decryptToBuffer } from '../crypto/aead.js'
import { loadKmsKey, zeroBuffer } from '../crypto/keys.js'
import { query } from '../db/queries.js'
import { directEgressDispatcher, getDispatcherForAccount } from './egressDispatcher.js'
import { acceptLanguageForRegion, acceptLanguageForTimezone, timezoneForRegion } from './persona.js'

export type AntigravityEgressErrorCode =
  | 'account_not_found'
  | 'account_not_active'
  | 'proxy_inactive'
  | 'proxy_decrypt_failed'
  | 'dispatcher_unavailable'

export class AntigravityEgressError extends Error {
  readonly code: AntigravityEgressErrorCode
  readonly details: { accountId?: string; proxyId?: string | null }

  constructor(
    code: AntigravityEgressErrorCode,
    message: string,
    details: { accountId?: string; proxyId?: string | null } = {},
    opts?: { cause?: unknown },
  ) {
    super(message, opts)
    this.name = 'AntigravityEgressError'
    this.code = code
    this.details = details
  }
}

export interface AntigravityEgressDispatcher {
  accountId: bigint
  proxyId: bigint | null
  proxyRegion: string | null
  personaTimezone: string | null
  acceptLanguage: string
  dispatcher: Dispatcher
}

export interface AntigravityEgressResolverDeps {
  queryFn?: typeof query
  keyFn?: () => Buffer
  dispatcherFactory?: typeof getDispatcherForAccount
  directDispatcher?: () => Dispatcher
}

interface RawAntigravityEgressRow {
  id?: string
  status?: string
  disabled_by?: string | null
  egress_proxy_id?: string | null
  persona_timezone?: string | null
  proxy_status?: string | null
  proxy_region?: string | null
  proxy_url_enc?: Buffer | null
  proxy_url_nonce?: Buffer | null
}

/**
 * - When `gemini_oauth_accounts.egress_proxy_id IS NULL`: returns `directEgressDispatcher()` (zero IP jump for legacy accounts).
 * - When `egress_proxy_id IS NOT NULL`: fail-closed proxy resolution via `egress_proxies` (uses cache key `'ag:' + id` to avoid colliding with `claude_accounts.id`). NEVER falls back to direct!
 */
export async function resolveAntigravityAccountEgressDispatcher(
  accountId: bigint | string,
  deps: AntigravityEgressResolverDeps = {},
): Promise<AntigravityEgressDispatcher> {
  const id = String(accountId)
  const queryFn = deps.queryFn ?? query
  const keyFn = deps.keyFn ?? loadKmsKey
  const dispatcherFactory = deps.dispatcherFactory ?? getDispatcherForAccount
  const directFn = deps.directDispatcher ?? directEgressDispatcher

  const res = await queryFn<RawAntigravityEgressRow>(
    `SELECT a.id::text AS id,
            a.status,
            a.disabled_by,
            a.egress_proxy_id::text AS egress_proxy_id,
            a.persona_timezone,
            ep.status AS proxy_status,
            ep.region AS proxy_region,
            ep.url_enc AS proxy_url_enc,
            ep.url_nonce AS proxy_url_nonce
       FROM gemini_oauth_accounts a
       LEFT JOIN egress_proxies ep ON ep.id = a.egress_proxy_id
      WHERE a.id = $1`,
    [id],
  )

  const row = res.rows[0]
  if (!row) {
    throw new AntigravityEgressError('account_not_found', `antigravity account ${id} not found`, {
      accountId: id,
    })
  }

  const rowId = row.id ?? id
  const proxyIdStr = row.egress_proxy_id ?? null

  if (
    row.disabled_by != null ||
    (row.status !== undefined && row.status !== 'active' && row.status !== 'cooldown')
  ) {
    throw new AntigravityEgressError(
      'account_not_active',
      `antigravity account ${rowId} is ${row.status ?? 'disabled'}`,
      { accountId: rowId, proxyId: proxyIdStr },
    )
  }

  const explicitTimezone =
    typeof row.persona_timezone === 'string' && row.persona_timezone.trim().length > 0
      ? row.persona_timezone.trim()
      : null

  if (proxyIdStr === null) {
    if (!deps.dispatcherFactory) {
      await getDispatcherForAccount(`ag:${rowId}`, null, null)
    }
    return {
      accountId: BigInt(rowId),
      proxyId: null,
      proxyRegion: null,
      personaTimezone: explicitTimezone,
      acceptLanguage: acceptLanguageForTimezone(explicitTimezone),
      dispatcher: directFn(),
    }
  }

  if (row.proxy_status !== 'active' || row.proxy_url_enc == null || row.proxy_url_nonce == null) {
    if (!deps.dispatcherFactory) {
      await getDispatcherForAccount(`ag:${rowId}`, null, null)
    }
    throw new AntigravityEgressError(
      'proxy_inactive',
      `antigravity account ${rowId} egress proxy ${proxyIdStr} is not active`,
      { accountId: rowId, proxyId: proxyIdStr },
    )
  }

  let proxyUrl = ''
  let key: Buffer | null = null
  try {
    key = Buffer.from(keyFn())
    const proxyUrlBuf = decryptToBuffer(row.proxy_url_enc, row.proxy_url_nonce, key)
    try {
      proxyUrl = proxyUrlBuf.toString('utf8')
    } finally {
      zeroBuffer(proxyUrlBuf)
    }
  } catch (err) {
    if (!deps.dispatcherFactory) {
      await getDispatcherForAccount(`ag:${rowId}`, null, null)
    }
    throw new AntigravityEgressError(
      'proxy_decrypt_failed',
      `failed to decrypt antigravity account ${rowId} egress proxy`,
      { accountId: rowId, proxyId: proxyIdStr },
      { cause: err },
    )
  } finally {
    if (key) zeroBuffer(key)
  }

  const cacheKey = `ag:${rowId}`
  const dispatcher = await dispatcherFactory(cacheKey, proxyUrl, null)
  if (!dispatcher) {
    throw new AntigravityEgressError(
      'dispatcher_unavailable',
      `failed to build dispatcher for antigravity account ${rowId}`,
      { accountId: rowId, proxyId: proxyIdStr },
    )
  }

  const proxyRegion =
    typeof row.proxy_region === 'string' && row.proxy_region.trim().length > 0
      ? row.proxy_region.trim().toUpperCase()
      : null

  return {
    accountId: BigInt(rowId),
    proxyId: BigInt(proxyIdStr),
    proxyRegion,
    personaTimezone: explicitTimezone ?? (proxyRegion ? timezoneForRegion(proxyRegion) : null),
    acceptLanguage: proxyRegion
      ? acceptLanguageForRegion(proxyRegion)
      : acceptLanguageForTimezone(explicitTimezone),
    dispatcher,
  }
}
