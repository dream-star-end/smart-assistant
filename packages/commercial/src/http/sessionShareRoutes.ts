/**
 * Session read-only share links (PR-2A):
 *
 *   POST   /api/me/sessions/:id/shares             create a frozen read-only share snapshot (returns plaintext token once)
 *   GET    /api/me/sessions/:id/shares             list active (non-revoked) shares for this session (never returns token_hash)
 *   DELETE /api/me/sessions/:id/shares/:shareId    soft-revoke a share (revoked_at = NOW())
 *   GET    /api/public/shares/:token               public read-only snapshot (no auth, no-store, noindex, sanitized)
 */
import { createHash, randomBytes } from 'node:crypto'
import type { IncomingMessage, ServerResponse } from 'node:http'
import { query, type QueryRunner } from '../db/queries.js'
import { loadOwnedSessionForShare } from '../db/sessions/pgSessionShareLookup.js'
import { authenticateActiveCommercialUser } from './activeUserAuth.js'
import {
  type AuthenticatedHttpUser,
  type CommercialHttpDeps,
  type RequestContext,
  type RouteHandler,
  enforceRateLimit,
} from './routes/shared.js'
import { HttpError, readJsonBody, sendJson } from './util.js'
import { SESSION_SHARE_LIMIT_IDS, sessionShareLimits } from './sessionShareLimits.js'

const SESSION_SHARES_RE = /^\/api\/me\/sessions\/([^/]+)\/shares\/?$/
const SESSION_SHARE_ITEM_RE = /^\/api\/me\/sessions\/([^/]+)\/shares\/([^/]+)\/?$/
const PUBLIC_SHARE_RE = /^\/api\/public\/shares\/([^/]+)\/?$/
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i
const PUBLIC_TOKEN_RE = /^[A-Za-z0-9_-]{32,128}$/

const DEFAULT_EXPIRES_DAYS = 30

const PUBLIC_SHARE_RATE_LIMIT = {
  scope: 'public_session_share',
  windowSeconds: 60,
  max: 60,
} as const

export interface SanitizedShareMessage {
  role: 'user' | 'assistant'
  text: string
  ts?: number
}

export interface SanitizedShareSnapshot {
  version: 1
  title: string
  agentName: string
  range: 'last' | 'last3' | 'all'
  messages: SanitizedShareMessage[]
}

export interface SessionShareRouteOverrides {
  runner?: QueryRunner
  authenticate?: (req: IncomingMessage) => Promise<AuthenticatedHttpUser>
  now?: () => Date
  randomToken?: () => string
}

export function hashShareToken(token: string): string {
  return createHash('sha256').update(token).digest('hex')
}

function generateShareToken(): string {
  return randomBytes(32).toString('base64url')
}

function decodeSessionId(raw: string): string {
  let id: string
  try {
    id = decodeURIComponent(raw)
  } catch {
    throw new HttpError(400, 'INVALID_SESSION_ID', 'invalid session id')
  }
  if (!id || id.length > 160 || id.includes('\0') || /\s/.test(id)) {
    throw new HttpError(400, 'INVALID_SESSION_ID', 'invalid session id')
  }
  return id
}

function sanitizeText(raw: unknown, maxLen: number): string {
  if (typeof raw !== 'string') return ''
  return raw.split('\u0000').join('').slice(0, maxLen)
}

/**
 * Strip all non-conversational / sensitive fields (sessionKey, file paths, tool payloads,
 * thinking blocks, tokens) and retain only user/assistant messages.
 */
export function sanitizeShareMessages(
  raw: unknown,
  opts?: { maxMessages?: number },
): SanitizedShareMessage[] {
  if (!Array.isArray(raw)) return []
  const defaultMaxMessages = sessionShareLimits.resolve(SESSION_SHARE_LIMIT_IDS.maxSnapshotMessages)
  const maxMessageTextChars = sessionShareLimits.resolve(SESSION_SHARE_LIMIT_IDS.maxMessageTextChars)
  const maxMessages = opts?.maxMessages ?? defaultMaxMessages
  const out: SanitizedShareMessage[] = []
  for (const item of raw) {
    if (!item || typeof item !== 'object' || Array.isArray(item)) continue
    const rec = item as Record<string, unknown>
    const role = rec.role
    if (role !== 'user' && role !== 'assistant') continue
    // Exclude tool / process / thinking / system-synthetic entries if present in raw DB rows.
    if (rec.synthetic === true || rec.hidden === true || rec.kind === 'tool' || rec.kind === 'thinking') {
      continue
    }
    const rawText = rec.text ?? rec.content
    if (typeof rawText === 'string' && rawText.length > maxMessageTextChars) {
      sessionShareLimits.enforce(SESSION_SHARE_LIMIT_IDS.maxMessageTextChars, rawText.length)
    }
    const text = sanitizeText(rawText, maxMessageTextChars).trim()
    if (!text) continue
    const ts =
      typeof rec.ts === 'number' && Number.isFinite(rec.ts) && rec.ts > 0 ? Math.trunc(rec.ts) : undefined
    out.push(ts !== undefined ? { role, text, ts } : { role, text })
    if (out.length >= maxMessages) {
      if (raw.length > maxMessages && Number.isFinite(maxMessages)) {
        sessionShareLimits.enforce(SESSION_SHARE_LIMIT_IDS.maxSnapshotMessages, raw.length)
      }
      break
    }
  }
  return out
}

function selectRangeMessages(
  messages: SanitizedShareMessage[],
  range: 'last' | 'last3' | 'all',
): SanitizedShareMessage[] {
  if (range === 'all' || messages.length === 0) return messages
  const maxTurns = range === 'last' ? 1 : 3
  let userSeen = 0
  let cutIndex = 0
  for (let i = messages.length - 1; i >= 0; i--) {
    if (messages[i]!.role === 'user') {
      userSeen += 1
      if (userSeen === maxTurns) {
        cutIndex = i
        break
      }
    }
  }
  return messages.slice(cutIndex)
}

function sanitizeStoredSnapshot(
  raw: unknown,
  fallbackTitle: string,
): { title: string; agentName: string; messages: SanitizedShareMessage[] } {
  const rec = raw && typeof raw === 'object' && !Array.isArray(raw) ? (raw as Record<string, unknown>) : {}
  const maxTitleChars = sessionShareLimits.resolve(SESSION_SHARE_LIMIT_IDS.maxTitleChars)
  const maxAgentNameChars = sessionShareLimits.resolve(SESSION_SHARE_LIMIT_IDS.maxAgentNameChars)
  const title = sanitizeText(rec.title, maxTitleChars).trim() || fallbackTitle || '分享对话'
  const agentName = sanitizeText(rec.agentName, maxAgentNameChars).trim() || 'OpenClaude'
  const messages = sanitizeShareMessages(rec.messages)
  return { title, agentName, messages }
}

function setPublicShareHeaders(res: ServerResponse): void {
  res.setHeader('Cache-Control', 'no-store')
  res.setHeader('X-Robots-Tag', 'noindex, nofollow')
}

async function authenticateUser(
  req: IncomingMessage,
  deps: CommercialHttpDeps,
  overrides?: SessionShareRouteOverrides,
): Promise<AuthenticatedHttpUser> {
  if (overrides?.authenticate) return overrides.authenticate(req)
  return authenticateActiveCommercialUser(req, deps.jwtSecret, {
    pool: deps.v3Supervisor?.pool,
    verifyActiveAccount: deps.verifyActiveAccount,
  })
}

/** POST /api/me/sessions/:id/shares */
export async function handleCreateSessionShare(
  req: IncomingMessage,
  res: ServerResponse,
  _ctx: RequestContext,
  deps: CommercialHttpDeps,
  overrides?: SessionShareRouteOverrides,
): Promise<void> {
  const pathname = new URL(req.url ?? '/', 'http://localhost').pathname
  const match = SESSION_SHARES_RE.exec(pathname)
  if (!match) throw new HttpError(404, 'NOT_FOUND', 'endpoint not found')
  const user = await authenticateUser(req, deps, overrides)
  const sessionId = decodeSessionId(match[1]!)
  const session = await loadOwnedSessionForShare(user.id, sessionId, overrides?.runner)
  if (!session) throw new HttpError(404, 'NOT_FOUND', 'session not found')

  const maxBodyBytes = sessionShareLimits.resolve(SESSION_SHARE_LIMIT_IDS.maxBodyBytes)
  const maxExpiresDays = sessionShareLimits.resolve(SESSION_SHARE_LIMIT_IDS.maxExpiresDays)
  const maxSnapshotMessages = sessionShareLimits.resolve(SESSION_SHARE_LIMIT_IDS.maxSnapshotMessages)
  const maxActiveShares = sessionShareLimits.resolve(SESSION_SHARE_LIMIT_IDS.maxActiveSharesPerSession)
  const maxTitleChars = sessionShareLimits.resolve(SESSION_SHARE_LIMIT_IDS.maxTitleChars)
  const maxAgentNameChars = sessionShareLimits.resolve(SESSION_SHARE_LIMIT_IDS.maxAgentNameChars)

  const rawBody = await readJsonBody(req, maxBodyBytes)
  if (!rawBody || typeof rawBody !== 'object' || Array.isArray(rawBody)) {
    throw new HttpError(400, 'BAD_REQUEST', 'expected a JSON object')
  }
  const body = rawBody as Record<string, unknown>

  const range: 'last' | 'last3' | 'all' =
    body.range === 'last' || body.range === 'last3' || body.range === 'all' ? body.range : 'all'

  let expiresInDays: number | null = DEFAULT_EXPIRES_DAYS
  if (body.expiresInDays === null || body.expiresInDays === 0) {
    expiresInDays = null
  } else if (body.expiresInDays !== undefined) {
    const n = Number(body.expiresInDays)
    if (!Number.isInteger(n) || n < 1 || n > maxExpiresDays) {
      if (Number.isInteger(n) && n > maxExpiresDays) {
        sessionShareLimits.enforce(SESSION_SHARE_LIMIT_IDS.maxExpiresDays, n)
      }
      throw new HttpError(400, 'BAD_REQUEST', `expiresInDays must be null or integer 1..${maxExpiresDays}`)
    }
    expiresInDays = n
  }

  let messages: SanitizedShareMessage[]
  if (body.messages !== undefined) {
    messages = sanitizeShareMessages(body.messages)
  } else {
    let parsed: unknown = []
    try {
      parsed = JSON.parse(session.messages || '[]')
    } catch {
      parsed = []
    }
    const allSanitized = sanitizeShareMessages(parsed, { maxMessages: Number.POSITIVE_INFINITY })
    const ranged = selectRangeMessages(allSanitized, range)
    if (ranged.length > maxSnapshotMessages) {
      sessionShareLimits.enforce(SESSION_SHARE_LIMIT_IDS.maxSnapshotMessages, ranged.length)
    }
    messages = ranged.length > maxSnapshotMessages ? ranged.slice(-maxSnapshotMessages) : ranged
  }
  if (messages.length === 0) {
    throw new HttpError(400, 'EMPTY_SNAPSHOT', 'no shareable messages in this session')
  }

  const activeCount = await query<{ n: string }>(
    'SELECT COUNT(*)::text AS n FROM session_shares WHERE user_id = $1::bigint AND session_id = $2 AND revoked_at IS NULL',
    [user.id, sessionId],
    overrides?.runner,
  )
  const currentActive = Number(activeCount.rows[0]?.n ?? 0)
  if (currentActive >= maxActiveShares) {
    sessionShareLimits.enforce(SESSION_SHARE_LIMIT_IDS.maxActiveSharesPerSession, currentActive + 1)
    throw new HttpError(409, 'SHARE_LIMIT', 'too many active shares on this session')
  }

  const title =
    sanitizeText(body.title, maxTitleChars).trim() ||
    sanitizeText(session.title, maxTitleChars).trim() ||
    '分享对话'
  const agentName = sanitizeText(body.agentName, maxAgentNameChars).trim() || 'OpenClaude'

  const snapshot: SanitizedShareSnapshot = {
    version: 1,
    title,
    agentName,
    range,
    messages,
  }

  const now = overrides?.now ? overrides.now() : new Date()
  const expiresAt =
    expiresInDays !== null ? new Date(now.getTime() + expiresInDays * 86_400_000) : null
  const rawToken = overrides?.randomToken ? overrides.randomToken() : generateShareToken()
  const tokenHash = hashShareToken(rawToken)

  const inserted = await query<{
    id: string
    title: string
    expires_at: Date | string | null
    created_at: Date | string
  }>(
    `INSERT INTO session_shares(token_hash, user_id, session_id, title, snapshot_json, expires_at)
     VALUES ($1, $2::bigint, $3, $4, $5::jsonb, $6)
     RETURNING id::text AS id, title, expires_at, created_at`,
    [tokenHash, user.id, sessionId, title, JSON.stringify(snapshot), expiresAt],
    overrides?.runner,
  )
  const row = inserted.rows[0]!
  const createdAtIso =
    row.created_at instanceof Date ? row.created_at.toISOString() : String(row.created_at)
  const expiresAtIso =
    row.expires_at === null
      ? null
      : row.expires_at instanceof Date
        ? row.expires_at.toISOString()
        : String(row.expires_at)

  res.setHeader('Cache-Control', 'no-store')
  sendJson(res, 201, {
    share: {
      id: row.id,
      sessionId,
      title: row.title,
      token: rawToken,
      url: `/share/${rawToken}`,
      expiresAt: expiresAtIso,
      createdAt: createdAtIso,
    },
  })
}

/** GET /api/me/sessions/:id/shares */
export async function handleListSessionShares(
  req: IncomingMessage,
  res: ServerResponse,
  _ctx: RequestContext,
  deps: CommercialHttpDeps,
  overrides?: SessionShareRouteOverrides,
): Promise<void> {
  const pathname = new URL(req.url ?? '/', 'http://localhost').pathname
  const match = SESSION_SHARES_RE.exec(pathname)
  if (!match) throw new HttpError(404, 'NOT_FOUND', 'endpoint not found')
  const user = await authenticateUser(req, deps, overrides)
  const sessionId = decodeSessionId(match[1]!)
  const session = await loadOwnedSessionForShare(user.id, sessionId, overrides?.runner)
  if (!session) throw new HttpError(404, 'NOT_FOUND', 'session not found')

  const nowMs = (overrides?.now ? overrides.now() : new Date()).getTime()
  const rows = await query<{
    id: string
    title: string
    expires_at: Date | string | null
    created_at: Date | string
  }>(
    `SELECT id::text AS id, title, expires_at, created_at
       FROM session_shares
      WHERE user_id = $1::bigint AND session_id = $2 AND revoked_at IS NULL
      ORDER BY created_at DESC
      LIMIT $3`,
    [
      user.id,
      sessionId,
      sessionShareLimits.resolve(SESSION_SHARE_LIMIT_IDS.maxActiveSharesPerSession),
    ],
    overrides?.runner,
  )

  res.setHeader('Cache-Control', 'no-store')
  sendJson(res, 200, {
    shares: rows.rows.map((row) => {
      const expiresAtIso =
        row.expires_at === null
          ? null
          : row.expires_at instanceof Date
            ? row.expires_at.toISOString()
            : String(row.expires_at)
      const createdAtIso =
        row.created_at instanceof Date ? row.created_at.toISOString() : String(row.created_at)
      const expired = expiresAtIso !== null && new Date(expiresAtIso).getTime() <= nowMs
      return {
        id: row.id,
        sessionId,
        title: row.title,
        expiresAt: expiresAtIso,
        createdAt: createdAtIso,
        expired,
      }
    }),
  })
}

/** DELETE /api/me/sessions/:id/shares/:shareId */
export async function handleRevokeSessionShare(
  req: IncomingMessage,
  res: ServerResponse,
  _ctx: RequestContext,
  deps: CommercialHttpDeps,
  overrides?: SessionShareRouteOverrides,
): Promise<void> {
  const pathname = new URL(req.url ?? '/', 'http://localhost').pathname
  const match = SESSION_SHARE_ITEM_RE.exec(pathname)
  if (!match) throw new HttpError(404, 'NOT_FOUND', 'endpoint not found')
  const user = await authenticateUser(req, deps, overrides)
  const sessionId = decodeSessionId(match[1]!)
  const shareId = match[2]!
  if (!UUID_RE.test(shareId)) {
    throw new HttpError(400, 'BAD_REQUEST', 'invalid share id')
  }

  const updated = await query<{ id: string; revoked_at: Date | string }>(
    `UPDATE session_shares
        SET revoked_at = NOW()
      WHERE id = $1::uuid AND user_id = $2::bigint AND session_id = $3 AND revoked_at IS NULL
      RETURNING id::text AS id, revoked_at`,
    [shareId, user.id, sessionId],
    overrides?.runner,
  )
  const row = updated.rows[0]
  if (!row) throw new HttpError(404, 'NOT_FOUND', 'share not found')

  const revokedAt =
    row.revoked_at instanceof Date ? row.revoked_at.toISOString() : String(row.revoked_at)
  res.setHeader('Cache-Control', 'no-store')
  sendJson(res, 200, { ok: true, id: row.id, revokedAt })
}

/** GET /api/public/shares/:token */
export async function handleGetPublicSessionShare(
  req: IncomingMessage,
  res: ServerResponse,
  ctx: RequestContext,
  deps: CommercialHttpDeps,
  overrides?: SessionShareRouteOverrides,
): Promise<void> {
  setPublicShareHeaders(res)
  const pathname = new URL(req.url ?? '/', 'http://localhost').pathname
  const match = PUBLIC_SHARE_RE.exec(pathname)
  if (!match) throw new HttpError(404, 'SHARE_NOT_FOUND', '分享链接不存在或已失效')
  let token: string
  try {
    token = decodeURIComponent(match[1]!)
  } catch {
    throw new HttpError(404, 'SHARE_NOT_FOUND', '分享链接不存在或已失效')
  }
  if (!PUBLIC_TOKEN_RE.test(token)) {
    throw new HttpError(404, 'SHARE_NOT_FOUND', '分享链接不存在或已失效')
  }

  if (deps.redis) {
    await enforceRateLimit(deps, PUBLIC_SHARE_RATE_LIMIT, ctx.clientIp || 'unknown')
  }

  const tokenHash = hashShareToken(token)
  const result = await query<{
    id: string
    title: string
    snapshot_json: unknown
    expires_at: Date | string | null
    revoked_at: Date | string | null
    created_at: Date | string
  }>(
    `SELECT id::text AS id, title, snapshot_json, expires_at, revoked_at, created_at
       FROM session_shares
      WHERE token_hash = $1
      LIMIT 1`,
    [tokenHash],
    overrides?.runner,
  )
  const row = result.rows[0]
  if (!row) {
    throw new HttpError(404, 'SHARE_NOT_FOUND', '分享链接不存在或已失效')
  }
  if (row.revoked_at !== null) {
    throw new HttpError(410, 'SHARE_REVOKED', '该分享链接已被创建者撤销')
  }
  const nowMs = (overrides?.now ? overrides.now() : new Date()).getTime()
  const expiresAtIso =
    row.expires_at === null
      ? null
      : row.expires_at instanceof Date
        ? row.expires_at.toISOString()
        : String(row.expires_at)
  if (expiresAtIso !== null && new Date(expiresAtIso).getTime() <= nowMs) {
    throw new HttpError(410, 'SHARE_EXPIRED', '该分享链接已过期')
  }

  const createdAtIso =
    row.created_at instanceof Date ? row.created_at.toISOString() : String(row.created_at)
  const sanitized = sanitizeStoredSnapshot(row.snapshot_json, row.title)

  sendJson(res, 200, {
    share: {
      id: row.id,
      title: sanitized.title,
      agentName: sanitized.agentName,
      messages: sanitized.messages,
      createdAt: createdAtIso,
      expiresAt: expiresAtIso,
    },
  })
}

export async function dispatchSessionSharePost(
  req: IncomingMessage,
  res: ServerResponse,
  ctx: RequestContext,
  deps: CommercialHttpDeps,
  fallback: RouteHandler,
): Promise<void> {
  const pathname = new URL(req.url ?? '/', 'http://localhost').pathname
  if (SESSION_SHARES_RE.test(pathname)) {
    return handleCreateSessionShare(req, res, ctx, deps)
  }
  return fallback(req, res, ctx, deps)
}

export async function dispatchSessionShareGet(
  req: IncomingMessage,
  res: ServerResponse,
  ctx: RequestContext,
  deps: CommercialHttpDeps,
  fallback: RouteHandler,
): Promise<void> {
  const pathname = new URL(req.url ?? '/', 'http://localhost').pathname
  if (SESSION_SHARES_RE.test(pathname)) {
    return handleListSessionShares(req, res, ctx, deps)
  }
  return fallback(req, res, ctx, deps)
}

export async function dispatchSessionShareDelete(
  req: IncomingMessage,
  res: ServerResponse,
  ctx: RequestContext,
  deps: CommercialHttpDeps,
  fallback: RouteHandler,
): Promise<void> {
  const pathname = new URL(req.url ?? '/', 'http://localhost').pathname
  if (SESSION_SHARE_ITEM_RE.test(pathname)) {
    return handleRevokeSessionShare(req, res, ctx, deps)
  }
  return fallback(req, res, ctx, deps)
}
