import type { IncomingMessage, ServerResponse } from 'node:http'
import { fileURLToPath } from 'node:url'
import { controlPlaneIdentity } from '../../admin/observabilityIdentity.js'
import { admitRequest } from '../../middleware/requestAdmission.js'
import { getPool } from '../../db/index.js'
import {
  buildBaselineManifest,
  buildSystemEvalOverview,
} from '../../observability/systemEvalRegistry.js'
import type { CommercialHttpDeps, RequestContext } from '../handlers.js'
import { HttpError, sendJson } from '../util.js'

function options(req: IncomingMessage) {
  if (req.method !== 'GET') throw new HttpError(405, 'METHOD_NOT_ALLOWED', 'GET required')
  const params = new URL(req.url ?? '/', 'http://localhost').searchParams.getAll('windowDays')
  const days = params[0] ?? '7'
  if (params.length > 1 || (days !== '7' && days !== '30'))
    throw new HttpError(400, 'BAD_REQUEST', 'windowDays must be 7 or 30')
  return {
    windowDays: days === '7' ? (7 as const) : (30 as const),
    repoRoot: fileURLToPath(new URL('../../../../../', import.meta.url)),
    commitSha: controlPlaneIdentity().commit ?? 'unknown',
  }
}

export async function handleAdminSystemEvalOverview(
  req: IncomingMessage,
  res: ServerResponse,
  _ctx: RequestContext,
  deps: CommercialHttpDeps,
): Promise<void> {
  await admitRequest('admin-read', req, deps)
  const opts = options(req)
  sendJson(res, 200, await buildSystemEvalOverview(getPool(), opts))
}
export async function handleAdminSystemEvalBaseline(
  req: IncomingMessage,
  res: ServerResponse,
  _ctx: RequestContext,
  deps: CommercialHttpDeps,
): Promise<void> {
  await admitRequest('admin-read', req, deps)
  const opts = options(req)
  sendJson(res, 200, await buildBaselineManifest(getPool(), opts))
}
