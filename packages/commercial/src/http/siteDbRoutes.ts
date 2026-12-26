/**
 * OCV5-1207 — Site DB Pool HTTP routes under `/api/sites/:slug/pg*`:
 *   - Owner management (`requireAuth`): GET /pg, POST /pg/provision, DELETE /pg
 *   - Edge runtime proxy (`x-oc-site-edge-secret` timingSafeEqual + `x-oc-site-slug` + `x-oc-site-id`):
 *     POST /pg/runtime/query, POST /pg/runtime/tx
 */
import { timingSafeBufEqual } from '../crypto/digest.js'
import type { IncomingMessage, ServerResponse } from 'node:http'
import type { SiteDbPoolService } from '../sites/db-pool/service.js'
import { SiteDbPoolError } from '../sites/db-pool/types.js'
import { admitRequest } from '../middleware/requestAdmission.js'
import type { CommercialHttpDeps, RequestContext } from './routes/shared.js'
import { HttpError, readJsonBody, sendJson } from './util.js'

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i

function requirePoolService(deps: CommercialHttpDeps): SiteDbPoolService {
  if (!deps.siteDbPoolService) {
    throw new HttpError(503, 'SITE_DB_POOL_DISABLED', '云端站点 PostgreSQL 池尚未启用')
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

function readHeaderStr(req: IncomingMessage, name: string): string {
  const raw = req.headers[name]
  if (typeof raw === 'string') return raw.trim()
  if (Array.isArray(raw) && typeof raw[0] === 'string') return raw[0].trim()
  return ''
}

function verifyEdgeRuntimeAuth(
  req: IncomingMessage,
  slug: string,
  deps: CommercialHttpDeps,
): { edgeSiteId: string } {
  const expected = deps.siteEdgeSecret?.trim() || ''
  const provided = readHeaderStr(req, 'x-oc-site-edge-secret')
  if (!expected || !provided) {
    throw new HttpError(401, 'UNAUTHORIZED', 'missing edge secret')
  }
  const a = Buffer.from(provided, 'utf8')
  const b = Buffer.from(expected, 'utf8')
  if (a.length !== b.length || !timingSafeBufEqual(a, b)) {
    throw new HttpError(401, 'UNAUTHORIZED', 'invalid edge secret')
  }
  const hdrSlug = readHeaderStr(req, 'x-oc-site-slug')
  if (!hdrSlug || hdrSlug.toLowerCase() !== slug.toLowerCase()) {
    throw new HttpError(403, 'FORBIDDEN', 'edge slug mismatch')
  }
  const edgeSiteId = readHeaderStr(req, 'x-oc-site-id')
  if (!UUID_RE.test(edgeSiteId)) {
    throw new HttpError(400, 'INVALID_INPUT', 'invalid x-oc-site-id')
  }
  return { edgeSiteId }
}

async function readJsonObj(req: IncomingMessage): Promise<Record<string, unknown>> {
  const raw = await readJsonBody(req)
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return {}
  return raw as Record<string, unknown>
}

function parseUserId(raw: string): number {
  if (!/^[1-9]\d{0,18}$/.test(raw)) throw new HttpError(401, 'UNAUTHORIZED', 'invalid user id')
  const n = Number(raw)
  if (!Number.isSafeInteger(n) || n <= 0)
    throw new HttpError(401, 'UNAUTHORIZED', 'invalid user id')
  return n
}

export async function tryDispatchSitePgSlugRoute(
  req: IncomingMessage,
  res: ServerResponse,
  _ctx: RequestContext,
  deps: CommercialHttpDeps,
): Promise<boolean> {
  const pathname = new URL(req.url || '/', 'http://localhost').pathname
  const m = /^\/api\/sites\/([^/]+)\/pg(\/.*)?$/.exec(pathname)
  if (!m) return false

  let slug: string
  try {
    slug = decodeURIComponent(m[1]!)
  } catch {
    throw new HttpError(400, 'INVALID_INPUT', 'invalid slug')
  }
  const tail = m[2] ?? ''
  const method = (req.method || 'GET').toUpperCase()

  try {
    // ── Edge Runtime Proxy: POST /api/sites/:slug/pg/runtime/{query|tx} ──
    if (tail === '/runtime/query') {
      if (method !== 'POST') throw new HttpError(405, 'METHOD_NOT_ALLOWED', 'POST required')
      const { edgeSiteId } = verifyEdgeRuntimeAuth(req, slug, deps)
      const body = await readJsonObj(req)
      const out = await requirePoolService(deps).executeRuntimeQuery(edgeSiteId, {
        sql: String(body.sql ?? ''),
        ...(Array.isArray(body.params) ? { params: body.params } : {}),
        ...(typeof body.timeoutMs === 'number' ? { timeoutMs: body.timeoutMs } : {}),
        ...(typeof body.maxRows === 'number' ? { maxRows: body.maxRows } : {}),
      })
      sendJson(res, 200, out)
      return true
    }

    if (tail === '/runtime/tx') {
      if (method !== 'POST') throw new HttpError(405, 'METHOD_NOT_ALLOWED', 'POST required')
      const { edgeSiteId } = verifyEdgeRuntimeAuth(req, slug, deps)
      const body = await readJsonObj(req)
      const out = await requirePoolService(deps).executeRuntimeTx(edgeSiteId, {
        statements: Array.isArray(body.statements)
          ? (body.statements as Array<{ sql: string; params?: unknown[] }>)
          : [],
        ...(typeof body.timeoutMs === 'number' ? { timeoutMs: body.timeoutMs } : {}),
        ...(typeof body.maxRows === 'number' ? { maxRows: body.maxRows } : {}),
      })
      sendJson(res, 200, out)
      return true
    }

    // ── Owner / Member Console Routes ──
    const user = await admitRequest('signed-in', req, deps)
    const userId = parseUserId(user.id)
    if (!deps.sites?.enabled) {
      throw new HttpError(503, 'SITES_DISABLED', '站点托管功能未启用')
    }
    const site = await deps.sites.getSite(userId, slug)
    const pool = requirePoolService(deps)

    if (tail === '' && method === 'GET') {
      const overview = await pool.getSitePgOverview(site.id, userId)
      sendJson(res, 200, overview)
      return true
    }

    if (tail === '/provision' && method === 'POST') {
      if (site.accessRole !== 'owner') {
        throw new HttpError(403, 'FORBIDDEN', '仅站点所有者可开通云端 PostgreSQL')
      }
      const body = await readJsonObj(req)
      const out = await pool.provisionSiteDbWithEntitlement(site.id, {
        userId,
        ...(typeof body.preferredRegion === 'string' && body.preferredRegion.trim()
          ? { preferredRegion: body.preferredRegion.trim() }
          : {}),
      })
      sendJson(res, 200, out)
      return true
    }

    if (tail === '' && method === 'DELETE') {
      if (site.accessRole !== 'owner') {
        throw new HttpError(403, 'FORBIDDEN', '仅站点所有者可删除云端 PostgreSQL')
      }
      const out = await pool.destroySiteDb(site.id)
      sendJson(res, 200, out)
      return true
    }

    throw new HttpError(405, 'METHOD_NOT_ALLOWED', 'method not allowed')
  } catch (err) {
    mapPoolError(err)
  }
}
