/**
 * OCV5-1207 — Admin control-plane HTTP routes for Site DB Pool (`/api/admin/v3/site-db-hosts*`).
 *
 * Auth boundary:
 *   `router.ts` runs `requireAdminVerifyDb` before dispatch and attaches the verified admin
 *   via `setVerifiedAdminForRequest`. Direct handler calls fall back to `requireAdminVerifyDb`
 *   so handlers always fail closed (401/403).
 */
import type { IncomingMessage, ServerResponse } from 'node:http'
import { requireAdminVerifyDb } from '../../admin/requireAdmin.js'
import type { SiteDbPoolService } from '../../sites/db-pool/service.js'
import { SiteDbPoolError } from '../../sites/db-pool/types.js'
import type { AuthedUser } from '../auth.js'
import type { CommercialHttpDeps, RequestContext } from '../routes/shared.js'
import { HttpError, readJsonBody, sendJson } from '../util.js'
import { getVerifiedAdminForRequest } from './modelPoolBindings.js'

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i
const PREFIX = '/api/admin/v3/site-db-hosts/'

async function requireVerifiedAdmin(
  req: IncomingMessage,
  deps: CommercialHttpDeps,
): Promise<AuthedUser> {
  const admin = getVerifiedAdminForRequest(req) ?? (await requireAdminVerifyDb(req, deps.jwtSecret))
  if (admin.role !== 'admin') {
    throw new HttpError(403, 'FORBIDDEN', 'admin role required')
  }
  return admin
}

function requireSiteDbPool(deps: CommercialHttpDeps): SiteDbPoolService {
  if (!deps.siteDbPoolService) {
    throw new HttpError(503, 'SITE_DB_POOL_DISABLED', '站点数据库节点池服务未启用')
  }
  return deps.siteDbPoolService
}

function mapPoolError(err: unknown): never {
  if (err instanceof HttpError) throw err
  if (err instanceof SiteDbPoolError) {
    throw new HttpError(err.status, err.code, err.message)
  }
  throw err
}

function extractIdAndAction(path: string): { id: string; action: string } {
  if (!path.startsWith(PREFIX)) {
    throw new HttpError(404, 'NOT_FOUND', 'endpoint not found')
  }
  const rest = path.slice(PREFIX.length)
  const parts = rest.split('/')
  const id = parts[0] ?? ''
  if (!UUID_RE.test(id)) {
    throw new HttpError(404, 'NOT_FOUND', 'invalid host id')
  }
  return { id, action: parts.slice(1).join('/') }
}

async function readJsonObj(req: IncomingMessage): Promise<Record<string, unknown>> {
  const raw = await readJsonBody(req)
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return {}
  return raw as Record<string, unknown>
}

export async function handleAdminListSiteDbHosts(
  req: IncomingMessage,
  res: ServerResponse,
  _ctx: RequestContext,
  deps: CommercialHttpDeps,
): Promise<void> {
  await requireVerifiedAdmin(req, deps)
  try {
    const hosts = await requireSiteDbPool(deps).listHosts()
    sendJson(res, 200, { hosts })
  } catch (err) {
    mapPoolError(err)
  }
}

export async function handleAdminAddSiteDbHost(
  req: IncomingMessage,
  res: ServerResponse,
  _ctx: RequestContext,
  deps: CommercialHttpDeps,
): Promise<void> {
  await requireVerifiedAdmin(req, deps)
  const body = await readJsonObj(req)
  try {
    const host = await requireSiteDbPool(deps).addHost({
      name: String(body.name ?? ''),
      region: typeof body.region === 'string' ? body.region : undefined,
      agentUrl: String(body.agentUrl ?? ''),
      agentSecret: String(body.agentSecret ?? ''),
      tlsCertPem: typeof body.tlsCertPem === 'string' ? body.tlsCertPem : null,
      sshHost: typeof body.sshHost === 'string' ? body.sshHost : null,
      sshPort: typeof body.sshPort === 'number' ? body.sshPort : undefined,
      maxDatabases: typeof body.maxDatabases === 'number' ? body.maxDatabases : undefined,
      expiresAt: typeof body.expiresAt === 'string' ? body.expiresAt : null,
      note: typeof body.note === 'string' ? body.note : null,
      skipInitialProbe: Boolean(body.skipInitialProbe),
    })
    sendJson(res, 201, { host })
  } catch (err) {
    mapPoolError(err)
  }
}

export async function handleAdminMigrateSiteDb(
  req: IncomingMessage,
  res: ServerResponse,
  _ctx: RequestContext,
  deps: CommercialHttpDeps,
): Promise<void> {
  await requireVerifiedAdmin(req, deps)
  const body = await readJsonObj(req)
  const siteId = typeof body.siteId === 'string' ? body.siteId.trim() : ''
  const targetHostId = typeof body.targetHostId === 'string' ? body.targetHostId.trim() : ''
  if (!UUID_RE.test(siteId) || !UUID_RE.test(targetHostId)) {
    throw new HttpError(400, 'INVALID_INPUT', 'siteId 和 targetHostId 必须是合法 UUID')
  }
  try {
    const result = await requireSiteDbPool(deps).migrateSiteDb(siteId, targetHostId)
    sendJson(res, 200, result)
  } catch (err) {
    mapPoolError(err)
  }
}

export async function handleAdminSiteDbHostGetSubresource(
  req: IncomingMessage,
  res: ServerResponse,
  _ctx: RequestContext,
  deps: CommercialHttpDeps,
): Promise<void> {
  await requireVerifiedAdmin(req, deps)
  const pathname = new URL(req.url || '/', 'http://localhost').pathname
  const { id, action } = extractIdAndAction(pathname)
  try {
    if (action === 'dbs') {
      const databases = await requireSiteDbPool(deps).listHostDatabases(id)
      sendJson(res, 200, { databases })
      return
    }
    throw new HttpError(404, 'NOT_FOUND', 'endpoint not found')
  } catch (err) {
    mapPoolError(err)
  }
}

export async function handleAdminSiteDbHostAction(
  req: IncomingMessage,
  res: ServerResponse,
  _ctx: RequestContext,
  deps: CommercialHttpDeps,
): Promise<void> {
  await requireVerifiedAdmin(req, deps)
  const pathname = new URL(req.url || '/', 'http://localhost').pathname
  const { id, action } = extractIdAndAction(pathname)
  const pool = requireSiteDbPool(deps)
  try {
    if (action === 'probe') {
      const host = await pool.probeHost(id)
      sendJson(res, 200, { host })
      return
    }
    if (action === 'drain') {
      const host = await pool.setHostStatus(id, 'draining')
      sendJson(res, 200, { host })
      return
    }
    if (action === 'ready') {
      const host = await pool.setHostStatus(id, 'ready')
      sendJson(res, 200, { host })
      return
    }
    if (action === 'offline') {
      const host = await pool.setHostStatus(id, 'offline')
      sendJson(res, 200, { host })
      return
    }
    if (action === 'remove') {
      const out = await pool.removeHost(id)
      sendJson(res, 200, out)
      return
    }
    if (action === 'backup') {
      const backup = await pool.triggerHostBackup(id)
      sendJson(res, 200, { backup })
      return
    }
    if (action === 'meta') {
      const body = await readJsonObj(req)
      const host = await pool.updateHostMeta(id, {
        ...(typeof body.maxDatabases === 'number' ? { maxDatabases: body.maxDatabases } : {}),
        ...(body.expiresAt !== undefined
          ? { expiresAt: typeof body.expiresAt === 'string' ? body.expiresAt : null }
          : {}),
        ...(body.note !== undefined
          ? { note: typeof body.note === 'string' ? body.note : null }
          : {}),
        ...(body.tlsCertPem !== undefined
          ? { tlsCertPem: typeof body.tlsCertPem === 'string' ? body.tlsCertPem : null }
          : {}),
        ...(typeof body.agentUrl === 'string' ? { agentUrl: body.agentUrl } : {}),
        ...(typeof body.agentSecret === 'string' && body.agentSecret.trim()
          ? { agentSecret: body.agentSecret }
          : {}),
      })
      sendJson(res, 200, { host })
      return
    }
    throw new HttpError(404, 'NOT_FOUND', 'endpoint not found')
  } catch (err) {
    mapPoolError(err)
  }
}
