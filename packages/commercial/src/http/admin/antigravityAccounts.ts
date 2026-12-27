/**
 * Admin API for Antigravity Google AI subscription accounts (OCV5-415 P2).
 *
 *   POST  /api/admin/antigravity-accounts/auth/start     {label}
 *   POST  /api/admin/antigravity-accounts/auth/complete  {sessionId, code}
 *   GET   /api/admin/antigravity-accounts
 *   PATCH /api/admin/antigravity-accounts/:id            {status: active|disabled}
 *
 * Never returns token material. Disable/enable writes status and disabled_by
 * in one UPDATE (OCV5-424 provenance rule).
 */
import { antigravityOauthSecret } from '../../configRegistry/integrationSettings.js'
import type { IncomingMessage, ServerResponse } from 'node:http'
import type { Pool } from 'pg'
import { AntigravityOAuthError } from '../../account-pool/antigravityOAuth.js'
import { getDispatcherForAccount } from '../../account-pool/egressDispatcher.js'
import { recordPoolEvent } from '../../account-pool/policy/events.js'
import {
  completeAntigravityAccountAuth,
  startAntigravityAccountAuth,
} from '../../admin/application/antigravityAccountAuth.js'
import { writeAdminAuditBestEffort } from '../../admin/audit.js'
import { admitRequest } from '../../middleware/requestAdmission.js'
import { getPool } from '../../db/index.js'
import type { CommercialHttpDeps, RequestContext } from '../handlers.js'
import { HttpError, readJsonBody, sendJson } from '../util.js'

export interface AdminAntigravityHandlerOverrides {
  pool?: Pick<Pool, 'query'>
  verifyAdmin?: (
    req: IncomingMessage,
    secret: CommercialHttpDeps['jwtSecret'],
  ) => Promise<{ id: bigint }>
  auditFn?: typeof writeAdminAuditBestEffort
}

// The optional verifier is a test seam. Never retry a denied override with
// the production policy or move either check after parsing/account I/O.
function admitAccountAdmin(
  policy: 'admin-read' | 'admin-live',
  req: IncomingMessage,
  deps: CommercialHttpDeps,
  overrides?: AdminAntigravityHandlerOverrides,
) {
  const verify = overrides?.verifyAdmin
  return verify == null ? admitRequest(policy, req, deps) : verify(req, deps.jwtSecret)
}

export const ANTIGRAVITY_ACCOUNTS_PATH = '/api/admin/antigravity-accounts'

function clientSecret(): string {
  const secret = antigravityOauthSecret()
  if (!secret)
    throw new HttpError(
      503,
      'ANTIGRAVITY_NOT_CONFIGURED',
      'OC_ANTIGRAVITY_OAUTH_CLIENT_SECRET is not set',
    )
  return secret
}

function objectBody(body: unknown): Record<string, unknown> {
  if (!body || typeof body !== 'object' || Array.isArray(body)) {
    throw new HttpError(400, 'VALIDATION', 'request body must be JSON object')
  }
  return body as Record<string, unknown>
}

export async function handleAdminAntigravityAuthStart(
  req: IncomingMessage,
  res: ServerResponse,
  ctx: RequestContext,
  deps: CommercialHttpDeps,
): Promise<void> {
  const admin = await admitRequest('admin-live', req, deps)
  clientSecret()
  const body = objectBody((await readJsonBody(req)) ?? {})
  const label = typeof body.label === 'string' ? body.label : ''
  let started: ReturnType<typeof startAntigravityAccountAuth>
  try {
    started = startAntigravityAccountAuth({ label })
  } catch (err) {
    throw new HttpError(400, 'VALIDATION', err instanceof Error ? err.message : 'invalid request')
  }
  await writeAdminAuditBestEffort(
    { adminId: admin.id, ip: ctx.clientIp, userAgent: ctx.userAgent },
    'antigravity_account.authorize',
    'antigravity_account:pending',
    undefined,
    { stage: 'start', label: label.trim() },
  )
  sendJson(res, 200, started)
}

export async function handleAdminAntigravityAuthComplete(
  req: IncomingMessage,
  res: ServerResponse,
  ctx: RequestContext,
  deps: CommercialHttpDeps,
): Promise<void> {
  const admin = await admitRequest('admin-live', req, deps)
  const secret = clientSecret()
  const body = objectBody((await readJsonBody(req)) ?? {})
  const sessionId = typeof body.sessionId === 'string' ? body.sessionId : ''
  const code = typeof body.code === 'string' ? body.code : ''
  let account: Awaited<ReturnType<typeof completeAntigravityAccountAuth>>
  try {
    account = await completeAntigravityAccountAuth({ sessionId, code }, { clientSecret: secret })
  } catch (err) {
    if (err instanceof AntigravityOAuthError) {
      throw new HttpError(502, 'OAUTH_FAILED', err.oauthCode ?? `http_${err.statusCode}`)
    }
    const message = err instanceof Error ? err.message : 'ANTIGRAVITY_AUTH_FAILED'
    throw new HttpError(message.endsWith('SESSION_NOT_FOUND') ? 404 : 400, 'OAUTH_FAILED', message)
  }
  await writeAdminAuditBestEffort(
    { adminId: admin.id, ip: ctx.clientIp, userAgent: ctx.userAgent },
    'antigravity_account.authorize',
    `antigravity_account:${account.accountId}`,
    undefined,
    { stage: 'complete', email: account.email, label: account.label },
  )
  sendJson(res, 200, account)
}

function parseOptionalTimezone(value: unknown): string | null {
  if (value === null || (typeof value === 'string' && value.trim().length === 0)) {
    return null
  }
  if (typeof value !== 'string') {
    throw new HttpError(400, 'VALIDATION', 'persona_timezone must be a valid IANA timezone or null')
  }
  const tz = value.trim()
  if (tz.length > 64) {
    throw new HttpError(400, 'VALIDATION', 'persona_timezone must be at most 64 characters')
  }
  try {
    new Intl.DateTimeFormat('en-US', { timeZone: tz }).format()
  } catch {
    throw new HttpError(400, 'VALIDATION', 'persona_timezone must be a valid IANA timezone or null')
  }
  return tz
}

function parseOptionalProxyId(value: unknown): string | null {
  if (value === null || value === '') return null
  if (typeof value === 'number') {
    if (!Number.isSafeInteger(value) || value < 1) {
      throw new HttpError(
        400,
        'VALIDATION',
        'egress_proxy_id must be a positive integer ID or null',
      )
    }
    return String(value)
  }
  if (typeof value === 'string') {
    const trimmed = value.trim()
    if (!trimmed) return null
    if (!/^[1-9][0-9]{0,18}$/.test(trimmed)) {
      throw new HttpError(
        400,
        'VALIDATION',
        'egress_proxy_id must be a positive integer ID or null',
      )
    }
    return trimmed
  }
  throw new HttpError(400, 'VALIDATION', 'egress_proxy_id must be a positive integer ID or null')
}

export async function handleAdminAntigravityAccountsList(
  req: IncomingMessage,
  res: ServerResponse,
  _ctx: RequestContext,
  deps: CommercialHttpDeps,
  overrides?: AdminAntigravityHandlerOverrides,
): Promise<void> {
  await admitAccountAdmin('admin-read', req, deps, overrides)
  const db = overrides?.pool ?? getPool()
  const rows = await db.query(
    `SELECT a.id::text AS id,
            a.label,
            a.email,
            a.paid_tier,
            a.tier_updated_at,
            a.status,
            a.health_score,
            a.cooldown_until,
            a.cooldown_reason,
            a.backoff_level,
            a.disabled_by,
            a.egress_proxy_id::text AS egress_proxy_id,
            ep.label AS egress_proxy_label,
            ep.region AS egress_proxy_region,
            a.persona_timezone,
            a.success_count::text AS success_count,
            a.fail_count::text AS fail_count,
            a.last_error,
            a.last_used_at,
            a.created_at,
            a.updated_at
       FROM gemini_oauth_accounts a
       LEFT JOIN egress_proxies ep ON ep.id = a.egress_proxy_id
      ORDER BY a.id`,
  )
  sendJson(res, 200, { accounts: rows.rows })
}

export async function handleAdminAntigravityAccountPatch(
  req: IncomingMessage,
  res: ServerResponse,
  ctx: RequestContext,
  deps: CommercialHttpDeps,
  overrides?: AdminAntigravityHandlerOverrides,
): Promise<void> {
  const admin = await admitAccountAdmin('admin-live', req, deps, overrides)
  const path = (req.url ?? '').split('?')[0] ?? ''
  const id = path.slice(`${ANTIGRAVITY_ACCOUNTS_PATH}/`.length)
  if (!/^[1-9][0-9]{0,18}$/.test(id)) throw new HttpError(404, 'NOT_FOUND', 'account not found')
  const body = objectBody((await readJsonBody(req)) ?? {})

  const hasStatus = body.status !== undefined
  const hasEgressProxyId =
    Object.prototype.hasOwnProperty.call(body, 'egress_proxy_id') &&
    body.egress_proxy_id !== undefined
  const hasPersonaTimezone =
    Object.prototype.hasOwnProperty.call(body, 'persona_timezone') &&
    body.persona_timezone !== undefined

  if (!hasStatus && !hasEgressProxyId && !hasPersonaTimezone) {
    throw new HttpError(
      400,
      'VALIDATION',
      'at least one of status, egress_proxy_id, or persona_timezone must be provided',
    )
  }

  if (hasStatus && body.status !== 'active' && body.status !== 'disabled') {
    throw new HttpError(400, 'VALIDATION', 'status must be active or disabled')
  }

  const db = overrides?.pool ?? getPool()
  let nextProxyId: string | null = null
  if (hasEgressProxyId) {
    nextProxyId = parseOptionalProxyId(body.egress_proxy_id)
    if (nextProxyId !== null) {
      const proxyRes = await db.query<{ id: string; status: string }>(
        'SELECT id::text AS id, status FROM egress_proxies WHERE id = $1',
        [nextProxyId],
      )
      const proxyRow = proxyRes.rows[0]
      if (!proxyRow) {
        throw new HttpError(400, 'VALIDATION', 'egress proxy not found')
      }
      if (proxyRow.status !== 'active') {
        throw new HttpError(400, 'VALIDATION', 'egress proxy is not active')
      }
    }
  }

  let nextTimezone: string | null = null
  if (hasPersonaTimezone) {
    nextTimezone = parseOptionalTimezone(body.persona_timezone)
  }

  const nextStatus = hasStatus ? (body.status as 'active' | 'disabled') : null

  const updated = await db.query<{
    id: string
    status: string
    egress_proxy_id: string | null
    persona_timezone: string | null
  }>(
    `UPDATE gemini_oauth_accounts
        SET status           = CASE WHEN $2::text IS NOT NULL THEN $2::text ELSE status END,
            disabled_by      = CASE WHEN $2::text = 'disabled' THEN 'admin'
                                    WHEN $2::text = 'active'   THEN NULL
                                    ELSE disabled_by END,
            cooldown_until   = CASE WHEN $2::text = 'active' THEN NULL ELSE cooldown_until END,
            cooldown_reason  = CASE WHEN $2::text = 'active' THEN NULL ELSE cooldown_reason END,
            backoff_level    = CASE WHEN $2::text = 'active' THEN 0    ELSE backoff_level END,
            next_probe_at    = CASE WHEN $2::text = 'active' THEN NULL ELSE next_probe_at END,
            egress_proxy_id  = CASE WHEN $3::boolean THEN $4::bigint ELSE egress_proxy_id END,
            persona_timezone = CASE WHEN $5::boolean THEN $6::text   ELSE persona_timezone END,
            updated_at       = NOW()
      WHERE id = $1
      RETURNING id::text AS id,
                status,
                egress_proxy_id::text AS egress_proxy_id,
                persona_timezone`,
    [id, nextStatus, hasEgressProxyId, nextProxyId, hasPersonaTimezone, nextTimezone],
  )
  if (updated.rowCount === 0) throw new HttpError(404, 'NOT_FOUND', 'account not found')

  if (nextStatus === 'active' && !overrides?.pool) {
    await recordPoolEvent({
      service: 'gemini',
      memberKind: 'account',
      memberId: id,
      outcome: 'admin_enable',
      fromStatus: null,
      toStatus: 'active',
      reason: null,
      until: null,
    })
  }

  if (hasEgressProxyId && nextProxyId === null) {
    await getDispatcherForAccount(`ag:${id}`, null, null)
  }

  await (overrides?.auditFn ?? writeAdminAuditBestEffort)(
    { adminId: admin.id, ip: ctx.clientIp, userAgent: ctx.userAgent },
    'antigravity_account.patch',
    `antigravity_account:${id}`,
    undefined,
    {
      ...(hasStatus ? { status: body.status } : {}),
      ...(hasEgressProxyId ? { egress_proxy_id: nextProxyId } : {}),
      ...(hasPersonaTimezone ? { persona_timezone: nextTimezone } : {}),
    },
  )
  sendJson(res, 200, updated.rows[0])
}
