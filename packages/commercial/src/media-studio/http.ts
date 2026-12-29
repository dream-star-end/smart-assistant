/**
 * Browser API for the media studio (OCV5-591 A1 skeleton; A2 adds brief/approve/annotations/takes).
 *
 *   GET    /api/studio/projects[?before=&limit=]
 *   POST   /api/studio/projects
 *   GET    /api/studio/projects/:id                  aggregate view
 *   PATCH  /api/studio/projects/:id                  {expectedRev, ...fields}
 *   DELETE /api/studio/projects/:id
 *   POST   /api/studio/projects/:id/pause|resume|cancel
 *   POST   /api/studio/projects/:id/uploads          raw body, Content-Type + Content-Length
 *   GET    /api/studio/music/search?provider=&text=&moods=&genres=&bpmMin=&bpmMax=&minSec=&maxSec=&vocals=&cursor=
 *   POST   /api/studio/music/tracks?title=&rights=own_or_licensed[&note=]   raw audio body (My Music)
 *   POST   /api/studio/projects/:id/music            {providerId, trackId} → a free music take
 *   PUT    /api/studio/projects/:id/music/edit       trim / place / loop / fades / ducking
 *   POST   /api/studio/projects/:id/export           {resolution, subtitles} → free re-compose (A2-1c)
 *   POST   /api/studio/projects/:id/annotations      {takeId, kind, tStartMs?, tEndMs?, geom?, text} → draft (A2-1b-2)
 *   PATCH  /api/studio/annotations/:id               a draft's fields;  DELETE a draft
 *   POST   /api/studio/annotations/:id/send|apply|reject
 *   POST   /api/studio/blobs/:sha/ticket             → {url, expiresInSeconds}
 *   GET    /api/studio/blobs/:sha?ticket=            Range-capable
 *
 * Everything is 404 unless OC_STUDIO_ENABLED=1 and the user is an admin or allow-listed (D13):
 * the surface does not reveal itself to anyone else.
 */
import type { IncomingMessage, ServerResponse } from 'node:http'
import { admitRequest } from '../middleware/requestAdmission.js'
import type { RequestContext } from '../http/routes/routeContext.js'
import { sendJson } from '../http/primitives.js'
import { HttpError, readJsonBody } from '../transport/requestBody.js'
import { defaultCutoverInFlightTracker } from '../logging/cutoverInFlight.js'
import {
  BLOB_TICKET_TTL_SECONDS,
  createBlobTicket,
  sendBlobFile,
  verifyBlobTicket,
} from './access.js'
import type { Pool } from 'pg'
import {
  type StudioRequest,
  UUID,
  bodyRecord,
  isHttpDisconnected,
  notFound,
} from './httpContext.js'
import { uploadMusic, uploadProjectAsset } from './httpUploads.js'
import { matchWorkflowRoute } from './httpWorkflow.js'
import { MEDIA_KINDS, MEDIA_SELECTION_KEYS, type MusicQuery } from './providers/types.js'
import {
  STUDIO_UPLOAD_MAX_BYTES,
  type StudioHttpDeps,
  enrichCreativeCapabilities,
} from './studioCapabilities.js'
import { getStudioVoiceService, parseVoiceSearchQuery } from './voices/index.js'

export const STUDIO_BROWSER_PREFIX = '/api/studio'
export { STUDIO_UPLOAD_MAX_BYTES, type StudioHttpDeps, enrichCreativeCapabilities }

async function enrichMusicCatalogAvailability(
  base: {
    kinds: Array<{
      kind: string
      providers: Array<{ id: string; trackCount?: number; empty?: boolean }>
    }>
  },
  pool: Pool | undefined,
): Promise<void> {
  if (!pool) return
  const musicKind = base.kinds.find((k) => k.kind === 'music')
  const catalog = musicKind?.providers.find((p) => p.id === 'music-catalog')
  if (!catalog) return
  const count = await pool
    .query<{ n: number }>('SELECT COUNT(*)::int AS n FROM studio_music_catalog WHERE active')
    .then((r) => r.rows[0]?.n ?? null)
    .catch(() => null)
  if (count !== null) {
    catalog.trackCount = count
    catalog.empty = count === 0
  }
}

async function describeProvidersResponse(
  studio: StudioHttpDeps,
  user: { id: string; role?: string },
): Promise<Record<string, unknown>> {
  const base = studio.providers?.describe(user) ?? {
    kinds: MEDIA_KINDS.map((kind) => ({
      kind,
      state: 'unconfigured',
      reason: 'NO_PROVIDER',
      providers: [],
    })),
  }
  const [directorModels] = await Promise.all([
    studio.directorModels
      ? studio.directorModels(user).catch(() => undefined)
      : Promise.resolve(undefined),
    studio.creative?.prepareSound?.(user.id),
    enrichMusicCatalogAvailability(base, studio.pool),
  ])
  const creative = enrichCreativeCapabilities(studio, user.id)
  return {
    ...base,
    ...(directorModels ? { directorModels } : {}),
    ...(creative ? { creative } : {}),
  }
}

const PROJECT_RE = new RegExp(
  `^/projects/(${UUID})(?:/(pause|resume|cancel|uploads|start|approve|voices|export|annotations|director-messages|flow|flow-apply|creative|creative-place))?$`,
)
const TAKE_SELECT_RE = new RegExp(`^/takes/(${UUID})/select$`)
const VOICE_NARRATION_RE = new RegExp(`^/assets/(${UUID})/narration$`)
const BLOB_RE = /^\/blobs\/([0-9a-f]{64})(\/ticket)?$/
const PROJECT_MUSIC_RE = new RegExp(`^/projects/(${UUID})/music(/edit)?$`)
const ANNOTATION_RE = new RegExp(`^/annotations/(${UUID})(?:/(send|apply|reject))?$`)

/** Music search query from the URL (OCV5-591 M1); bad numbers are refused, not ignored. */
function musicQuery(params: URLSearchParams): MusicQuery {
  const n = (k: string, lo: number, hi: number) => {
    const v = params.get(k)
    if (v === null || v === '') return undefined
    const x = Number(v)
    if (!Number.isFinite(x) || x < lo || x > hi)
      throw new HttpError(400, 'BAD_REQUEST', `${k} must be ${lo}..${hi}`)
    return x
  }
  const list = (k: string) => {
    const v = params.get(k)
    return v
      ? v
          .split(',')
          .map((s) => s.trim())
          .filter((s) => s && s.length <= 20)
          .slice(0, 12)
      : undefined
  }
  const vocals = params.get('vocals')
  const text = params.get('text')?.slice(0, 100) || undefined
  const moods = list('moods')
  const genres = list('genres')
  const bpmMin = n('bpmMin', 20, 300)
  const bpmMax = n('bpmMax', 20, 300)
  const minSec = n('minSec', 0, 1800)
  const maxSec = n('maxSec', 0, 1800)
  const limit = n('limit', 1, 50)
  const cursor = params.get('cursor')?.slice(0, 32) || undefined
  return {
    ...(text ? { text } : {}),
    ...(moods ? { moods } : {}),
    ...(genres ? { genres } : {}),
    ...(bpmMin !== undefined ? { bpmMin } : {}),
    ...(bpmMax !== undefined ? { bpmMax } : {}),
    ...(minSec !== undefined ? { minSec } : {}),
    ...(maxSec !== undefined ? { maxSec } : {}),
    ...(vocals === 'true' || vocals === 'false' ? { vocals: vocals === 'true' } : {}),
    ...(limit !== undefined ? { limit } : {}),
    ...(cursor ? { cursor } : {}),
  }
}

/** Accept either flat draft fields or a settings envelope; never forward server-owned settings. */
function projectFields(body: Record<string, unknown>): Record<string, unknown> {
  const { settings, ...fields } = body
  if (settings !== undefined) {
    const nested = bodyRecord(settings)
    for (const key of MEDIA_SELECTION_KEYS) {
      if (fields[key] === undefined && nested[key] !== undefined) fields[key] = nested[key]
    }
  }
  return fields
}

function requireOrchestrator(studio: StudioHttpDeps) {
  if (!studio.orchestrator)
    throw new HttpError(503, 'STUDIO_ORCHESTRATOR_OFF', 'the director agent is not running')
  return studio.orchestrator
}

async function handleProjectCollection({
  req,
  res,
  studio,
  url,
  user: { id: uid },
  method,
}: StudioRequest): Promise<void> {
  if (method === 'GET') {
    const limit = url.searchParams.has('limit') ? Number(url.searchParams.get('limit')) : undefined
    sendJson(
      res,
      200,
      await studio.store.listProjects(uid, {
        before: url.searchParams.get('before') ?? undefined,
        limit,
      }),
    )
    return
  }
  if (method === 'POST') {
    sendJson(res, 201, {
      project: await studio.store.createProject(
        uid,
        projectFields(bodyRecord(await readJsonBody(req))),
      ),
    })
    return
  }
  throw notFound()
}

async function searchMusic({ studio, user, res, url }: StudioRequest): Promise<void> {
  const id = url.searchParams.get('provider') ?? ''
  const source = studio.providers?.get(id)
  if (!source || source.kind !== 'music' || !source.search)
    throw new HttpError(400, 'BAD_REQUEST', 'provider is not a music source')
  if (source.status(user).state !== 'ready')
    throw new HttpError(409, 'STUDIO_MUSIC_UNAVAILABLE', 'this music source is not available')
  sendJson(res, 200, await source.search(user, musicQuery(url.searchParams)))
}

async function handleProjectMusic(
  { req, res, studio, user: { id: uid } }: StudioRequest,
  projectId: string,
  edit: boolean,
): Promise<void> {
  const api = requireOrchestrator(studio)
  const body = bodyRecord(await readJsonBody(req))
  if (edit) {
    sendJson(res, 200, { musicEdit: await api.setMusicEdit(uid, projectId, body) })
  } else {
    sendJson(res, 202, await api.selectMusic(uid, projectId, body))
  }
}

async function handleAnnotation(
  { req, res, method, studio, user: { id: uid } }: StudioRequest,
  id: string,
  act?: string,
): Promise<void> {
  const api = requireOrchestrator(studio).annotations
  if (!act && method === 'PATCH') {
    await api.update(uid, id, bodyRecord(await readJsonBody(req)))
  } else if (!act && method === 'DELETE') {
    await api.remove(uid, id)
  } else if (act === 'send' && method === 'POST') {
    await api.send(uid, id)
  } else if (act === 'apply' && method === 'POST') {
    await api.apply(uid, id)
  } else if (act === 'reject' && method === 'POST') {
    await api.reject(uid, id)
  } else {
    throw notFound()
  }
  sendJson(res, 200, { ok: true })
}

async function handleProject(
  { req, res, method, studio, user: { id: uid } }: StudioRequest,
  projectId: string,
): Promise<void> {
  if (method === 'GET') {
    const view = await studio.store.projectView(uid, projectId)
    if (!view) throw notFound()
    if (studio.workflowStore) {
      const [workflow, workflowTemplates] = await Promise.all([
        studio.workflowStore.getGraph(uid, projectId).catch(() => undefined),
        studio.workflowStore.listTemplates(uid).catch(() => undefined),
      ])
      if (workflow) view.workflow = workflow
      if (workflowTemplates) view.workflowTemplates = workflowTemplates
    }
    sendJson(res, 200, view)
    return
  }
  if (method === 'PATCH') {
    const body = bodyRecord(await readJsonBody(req))
    const { expectedRev, ...fields } = body
    sendJson(res, 200, {
      project: await studio.store.updateProject(
        uid,
        projectId,
        Number(expectedRev),
        projectFields(fields),
      ),
    })
    return
  }
  if (method === 'DELETE') {
    await studio.store.deleteProject(uid, projectId)
    sendJson(res, 200, { ok: true })
    return
  }
  throw notFound()
}

/** Commands that need a running director. Start and approve return only the refreshed
 * project view, unlike GET which also tries to load graph and template metadata.
 */
async function handleDirectorCommand(
  { req, res, studio, user: { id: uid } }: StudioRequest,
  projectId: string,
  action: string,
): Promise<void> {
  const api = requireOrchestrator(studio)
  if (action === 'start' || action === 'approve') {
    if (action === 'start') await api.start(uid, projectId)
    else await api.approve(uid, projectId)
    const view = await studio.store.projectView(uid, projectId)
    if (!view) throw notFound()
    sendJson(res, 200, view)
    return
  }
  const body = bodyRecord(await readJsonBody(req))
  switch (action) {
    case 'flow':
      return sendJson(res, 202, await api.generateFlow(uid, projectId, body))
    case 'flow-apply':
      return sendJson(res, 200, await api.applyFlow(uid, projectId, body))
    case 'voices':
      return sendJson(res, 201, await api.createVoice(uid, projectId, body))
    case 'annotations':
      return sendJson(res, 201, await api.annotations.create(uid, projectId, body))
    case 'director-messages':
      return sendJson(res, 202, await api.sendDirectorMessage(uid, projectId, body))
    case 'export': {
      const out = await api.requestExport(uid, projectId, body)
      return sendJson(res, 'reused' in out ? 200 : 202, out)
    }
    default:
      throw notFound()
  }
}

async function handleProjectAction(
  ctx: StudioRequest,
  projectId: string,
  action: string,
): Promise<void> {
  const {
    req,
    res,
    studio,
    user: { id: uid },
  } = ctx
  if (ctx.method !== 'POST') throw notFound()
  if (action === 'pause' || action === 'resume' || action === 'cancel') {
    const updated = await studio.store.transition(uid, projectId, action)
    if (action === 'resume') studio.orchestrator?.kick(projectId)
    sendJson(res, 200, { project: updated })
    return
  }
  if (action === 'creative' || action === 'creative-place') {
    if (!studio.creative?.allowed(uid) || !studio.orchestrator?.creative) throw notFound()
    const body = bodyRecord(await readJsonBody(req))
    sendJson(
      res,
      action === 'creative' ? 202 : 200,
      await studio.orchestrator.creative(uid, projectId, body, action === 'creative-place'),
    )
    return
  }
  if (action === 'uploads') return uploadProjectAsset(ctx, projectId)
  return handleDirectorCommand(ctx, projectId, action)
}

async function handleMediaRoute(ctx: StudioRequest): Promise<void> {
  const {
    method,
    path,
    res,
    studio,
    user: { id: uid },
  } = ctx
  if (path === '/music/search' && method === 'GET') return searchMusic(ctx)
  if (path === '/music/tracks' && method === 'POST') return uploadMusic(ctx)
  const music = PROJECT_MUSIC_RE.exec(path)
  if (music && method === (music[2] ? 'PUT' : 'POST'))
    return handleProjectMusic(ctx, music[1]!, Boolean(music[2]))

  const narration = VOICE_NARRATION_RE.exec(path)
  if (narration && method === 'POST') {
    sendJson(res, 200, await requireOrchestrator(studio).useVoiceForNarration(uid, narration[1]!))
    return
  }
  const annotation = ANNOTATION_RE.exec(path)
  if (annotation) return handleAnnotation(ctx, annotation[1]!, annotation[2])
  const take = TAKE_SELECT_RE.exec(path)
  if (take && method === 'POST') {
    sendJson(res, 200, await requireOrchestrator(studio).selectTake(uid, take[1]!))
    return
  }

  const project = PROJECT_RE.exec(path)
  if (!project) throw notFound()
  if (!project[2]) return handleProject(ctx, project[1]!)
  return handleProjectAction(ctx, project[1]!, project[2])
}

async function handleAdmittedRoute(ctx: StudioRequest): Promise<void> {
  const { method, path, res, studio, url, user } = ctx
  if (path === '/providers' && method === 'GET') {
    sendJson(res, 200, await describeProvidersResponse(studio, user))
    return
  }

  if (path === '/voices' && method === 'GET') {
    const query = parseVoiceSearchQuery(url.searchParams)
    const voiceService = getStudioVoiceService(studio)
    sendJson(res, 200, await voiceService.search({ user, ...query }))
    return
  }
  const workflow = matchWorkflowRoute(ctx)
  if (workflow) return workflow
  if (path === '/projects') return handleProjectCollection(ctx)
  return handleMediaRoute(ctx)
}

async function issueBlobTicket(
  { studio, user, res }: StudioRequest,
  jwtSecret: string | Uint8Array,
  sha: string,
): Promise<void> {
  // The user's own content, or an active curated-catalog track (a preview; OCV5-591 M1).
  if (!(await studio.blobs.open(BigInt(user.id), sha)) && !(await studio.blobs.openCatalog(sha)))
    throw notFound()
  const ticket = createBlobTicket(jwtSecret, user.id, sha)
  sendJson(res, 200, {
    url: `${STUDIO_BROWSER_PREFIX}/blobs/${sha}?ticket=${encodeURIComponent(ticket)}`,
    expiresInSeconds: BLOB_TICKET_TTL_SECONDS,
  })
}

export async function dispatchStudioRoute(
  req: IncomingMessage,
  res: ServerResponse,
  _ctx: RequestContext,
  deps: { jwtSecret: string | Uint8Array; studio?: StudioHttpDeps },
): Promise<void> {
  const studio = deps.studio
  if (!studio?.access.enabled) throw notFound()
  const tracker = studio.tracker ?? defaultCutoverInFlightTracker
  const url = new URL(req.url ?? '/', 'http://studio.invalid')
  if (
    url.pathname !== STUDIO_BROWSER_PREFIX &&
    !url.pathname.startsWith(`${STUDIO_BROWSER_PREFIX}/`)
  )
    throw notFound()
  const path = url.pathname.slice(STUDIO_BROWSER_PREFIX.length) || '/'
  const method = req.method ?? 'GET'

  // Ticketed blob read: an <img>/<video> element sends no Authorization header.
  const blob = BLOB_RE.exec(path)
  if (blob && !blob[2] && method === 'GET') {
    const ticket = url.searchParams.get('ticket')
    if (!ticket) throw new HttpError(401, 'UNAUTHORIZED', 'blob ticket required')
    const userId = verifyBlobTicket(deps.jwtSecret, ticket, blob[1]!)
    if (isHttpDisconnected(req, res)) return
    const release = tracker.begin('studio', res)
    try {
      const file =
        (await studio.blobs.open(BigInt(userId), blob[1]!)) ??
        (await studio.blobs.openCatalog(blob[1]!))
      if (!file) throw notFound()
      await sendBlobFile(req, res, file)
      return
    } finally {
      release()
    }
  }

  const user = await admitRequest('signed-in', req, deps)
  if (!studio.access.allows(user)) throw notFound()
  const ctx = { req, res, studio, tracker, url, path, method, user }
  if (blob?.[2] && method === 'POST') return issueBlobTicket(ctx, deps.jwtSecret, blob[1]!)
  return handleAdmittedRoute(ctx)
}
