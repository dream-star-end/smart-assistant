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
import { randomUUID } from 'node:crypto'
import type { IncomingMessage, ServerResponse } from 'node:http'
import { requireAuth } from '../middleware/auth.js'
import type { RequestContext } from '../http/routes/routeContext.js'
import { HttpError, readJsonBody, sendJson } from '../http/util.js'
import {
  type CutoverInFlightTracker,
  defaultCutoverInFlightTracker,
} from '../logging/cutoverInFlight.js'
import {
  BLOB_TICKET_TTL_SECONDS,
  type StudioAccess,
  createBlobTicket,
  sendBlobFile,
  verifyBlobTicket,
} from './access.js'
import type { Pool } from 'pg'
import type { GrokRunner, GrokVisionCatalog } from '../grok/visionProxy.js'
import { type StudioBlobStore, StudioBlobTooLargeError, StudioQuotaError } from './blobs.js'
import { audioDurationMs } from './music/audioLength.js'
import type { ComposeRunnerLike } from './orchestrator/compose.js'
import type { OrchestratorApi } from './orchestrator/service.js'
import type { ProviderRegistry } from './providers/registry.js'
import { MEDIA_KINDS, MEDIA_SELECTION_KEYS, type MusicQuery } from './providers/types.js'
import type { StudioStore } from './store.js'
import { DIRECTOR_BODY_BYTES } from './workflow/directorAttachments.js'
import { streamStudioDirector } from './workflow/directorStream.js'
import { enqueueWorkflowRun } from './workflow/runner.js'
import {
  type StudioWorkflowStore,
  type WorkflowGraphPatch,
  validateWorkflowPatchKeys,
} from './workflow/store.js'
import type { DirectorReference } from './workflow/types.js'

export const STUDIO_BROWSER_PREFIX = '/api/studio'
export const STUDIO_UPLOAD_MAX_BYTES = 25 * 1024 * 1024

export interface StudioHttpDeps {
  creative?: import('./orchestrator/creativeRunner.js').CreativeRunner
  access: StudioAccess
  pool?: Pool
  store: StudioStore
  workflowStore?: StudioWorkflowStore
  grok?: GrokRunner
  catalog?: GrokVisionCatalog
  blobs: StudioBlobStore
  /** OCV5-591 A2-0; absent → every media kind reads as not configured. */
  providers?: ProviderRegistry
  /** OCV5-591 A2-1; absent → start / approve / take selection answer 503. */
  orchestrator?: OrchestratorApi
  /** OCV5-591 A2-1c: the compose sandbox (OCV5-588), when OC_STUDIO_FFMPEG_IMAGE_ID is set. */
  compose?: ComposeRunnerLike
  /** Available director models for this user (Grok + flagship static vision fallbacks). */
  directorModels?: (user: { id: string; role?: string }) => Promise<
    Array<{ id: string; label: string }>
  >
  tracker?: CutoverInFlightTracker
}

async function enrichMusicCatalogAvailability(
  base: { kinds: Array<{ kind: string; providers: Array<Record<string, unknown>> }> },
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

export function enrichCreativeCapabilities(
  studio: Pick<StudioHttpDeps, 'creative' | 'compose'>,
  userId: string,
): Record<string, unknown> | undefined {
  const composeReady = Boolean(studio.compose?.configured())
  const base = studio.creative?.allowed(userId) ? studio.creative.capabilities(userId) : null
  if (!base && !composeReady) return undefined
  const flowUpscale = Boolean(base?.upscale)
  const upscaleMode: 'flow' | 'local' | 'off' = flowUpscale
    ? 'flow'
    : composeReady
      ? 'local'
      : 'off'
  return {
    ...(base ?? { sfx: false, engine: false, edge: false }),
    upscale: flowUpscale || composeReady,
    upscaleMode,
    ...(flowUpscale && composeReady ? { localUpscaleFallback: true } : {}),
    ambient: Boolean(studio.creative),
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
    studio.directorModels ? studio.directorModels(user).catch(() => undefined) : Promise.resolve(undefined),
    studio.creative?.prepareSound?.(user.id),
    enrichMusicCatalogAvailability(
      base as unknown as { kinds: Array<{ kind: string; providers: Array<Record<string, unknown>> }> },
      studio.pool,
    ),
  ])
  const creative = enrichCreativeCapabilities(studio, user.id)
  return {
    ...base,
    ...(directorModels ? { directorModels } : {}),
    ...(creative ? { creative } : {}),
  }
}

const UPLOAD_TYPES: Record<string, (b: Buffer) => boolean> = {
  'video/mp4': (b) => b.length >= 16 && b.toString('ascii', 4, 8) === 'ftyp' &&
    /^(?:isom|iso[2-9]|mp4[12]|avc1|M4V |MSNV)$/.test(b.toString('ascii', 8, 12)),
  'video/webm': (b) => b.length >= 12 && b.readUInt32BE(0) === 0x1a45dfa3 && b.subarray(0, 128).includes('webm'),
  'image/png': (b) => b.length >= 8 && b.readUInt32BE(0) === 0x89504e47,
  'image/jpeg': (b) => b.length >= 3 && b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff,
  'image/webp': (b) =>
    b.length >= 12 && b.toString('ascii', 0, 4) === 'RIFF' && b.toString('ascii', 8, 12) === 'WEBP',
  'audio/mpeg': (b) =>
    b.length >= 3 &&
    (b.toString('ascii', 0, 3) === 'ID3' || (b[0] === 0xff && (b[1]! & 0xe0) === 0xe0)),
  'audio/wav': (b) =>
    b.length >= 12 && b.toString('ascii', 0, 4) === 'RIFF' && b.toString('ascii', 8, 12) === 'WAVE',
}

const notFound = () => new HttpError(404, 'NOT_FOUND', 'not found')
const UUID = '[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}'
const PROJECT_RE = new RegExp(
  `^/projects/(${UUID})(?:/(pause|resume|cancel|uploads|start|approve|voices|export|annotations|director-messages|flow|flow-apply|creative|creative-place))?$`,
)
const TAKE_SELECT_RE = new RegExp(`^/takes/(${UUID})/select$`)
const VOICE_NARRATION_RE = new RegExp(`^/assets/(${UUID})/narration$`)
const BLOB_RE = /^\/blobs\/([0-9a-f]{64})(\/ticket)?$/
const PROJECT_MUSIC_RE = new RegExp(`^/projects/(${UUID})/music(/edit)?$`)
const ANNOTATION_RE = new RegExp(`^/annotations/(${UUID})(?:/(send|apply|reject))?$`)
const WORKFLOW_RE = new RegExp(
  `^/projects/(${UUID})/workflow(?:/(run|apply-template))?$`,
)
const WORKFLOW_NODE_TAKES_RE = new RegExp(`^/projects/(${UUID})/workflow/nodes/(${UUID})/takes$`)
const WORKFLOW_NODE_SELECT_RE = new RegExp(
  `^/projects/(${UUID})/workflow/nodes/(${UUID})/select-take$`,
)
const WORKFLOW_TEMPLATE_RE = new RegExp(`^/workflow-templates(?:/(${UUID}))?$`)
const DIRECTOR_ROUTE_RE = new RegExp(`^/projects/(${UUID})/director/(turns|stream)$`)
const MUSIC_AUDIO_TYPES = new Set(['audio/mpeg', 'audio/wav'])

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

function bodyRecord(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value))
    throw new HttpError(400, 'BAD_REQUEST', 'expected a JSON object')
  return value as Record<string, unknown>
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

async function readUpload(req: IncomingMessage): Promise<Buffer> {
  const declared = Number(req.headers['content-length'])
  if (!Number.isSafeInteger(declared) || declared <= 0)
    throw new HttpError(411, 'LENGTH_REQUIRED', 'Content-Length is required')
  if (declared > STUDIO_UPLOAD_MAX_BYTES)
    throw new HttpError(413, 'STUDIO_UPLOAD_TOO_LARGE', 'upload exceeds 25 MB')
  const chunks: Buffer[] = []
  let total = 0
  for await (const chunk of req) {
    const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)
    total += buf.length
    if (total > declared) throw new HttpError(400, 'BAD_REQUEST', 'body longer than Content-Length')
    chunks.push(buf)
  }
  if (total !== declared)
    throw new HttpError(400, 'BAD_REQUEST', 'body shorter than Content-Length')
  return Buffer.concat(chunks)
}

function mapStoreError(err: unknown): never {
  if (err instanceof StudioQuotaError)
    throw new HttpError(413, 'STUDIO_QUOTA', 'media studio storage is full')
  if (err instanceof StudioBlobTooLargeError)
    throw new HttpError(413, 'STUDIO_UPLOAD_TOO_LARGE', err.message)
  throw err
}

function isHttpDisconnected(req: IncomingMessage, res: ServerResponse): boolean {
  return (
    res.destroyed ||
    res.writableEnded ||
    res.closed ||
    Boolean(res.socket?.destroyed) ||
    Boolean(req.destroyed && !req.complete)
  )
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

  const user = await requireAuth(req, deps.jwtSecret)
  if (!studio.access.allows(user)) throw notFound()
  const uid = user.id

  if (blob?.[2] && method === 'POST') {
    // The user's own content, or an active curated-catalog track (a preview; OCV5-591 M1).
    if (
      !(await studio.blobs.open(BigInt(uid), blob[1]!)) &&
      !(await studio.blobs.openCatalog(blob[1]!))
    )
      throw notFound()
    const ticket = createBlobTicket(deps.jwtSecret, uid, blob[1]!)
    sendJson(res, 200, {
      url: `${STUDIO_BROWSER_PREFIX}/blobs/${blob[1]}?ticket=${encodeURIComponent(ticket)}`,
      expiresInSeconds: BLOB_TICKET_TTL_SECONDS,
    })
    return
  }

  if (path === '/providers' && method === 'GET') {
    sendJson(res, 200, await describeProvidersResponse(studio, user))
    return
  }

  // OCV5-1378: Media Studio workflow templates (built-ins + user-owned)
  const tplMatch = WORKFLOW_TEMPLATE_RE.exec(path)
  if (tplMatch) {
    if (!studio.workflowStore)
      throw new HttpError(503, 'STUDIO_WORKFLOW_OFF', 'workflow store is not available')
    const templateId = tplMatch[1]
    if (!templateId && method === 'GET') {
      sendJson(res, 200, await studio.workflowStore.listTemplates(uid))
      return
    }
    if (!templateId && method === 'POST') {
      const body = bodyRecord(await readJsonBody(req))
      const template = await studio.workflowStore.saveTemplate(uid, {
        name: String(body.name ?? ''),
        description: typeof body.description === 'string' ? body.description : undefined,
        category: typeof body.category === 'string' ? body.category : undefined,
        projectId: typeof body.projectId === 'string' ? body.projectId : undefined,
        graph:
          body.graph && typeof body.graph === 'object'
            ? (body.graph as Parameters<StudioWorkflowStore['saveTemplate']>[1]['graph'])
            : undefined,
      })
      sendJson(res, 201, { template })
      return
    }
    if (templateId && method === 'DELETE') {
      await studio.workflowStore.deleteTemplate(uid, templateId)
      sendJson(res, 200, { ok: true })
      return
    }
  }

  // OCV5-1378: Media Studio DAG workflow graph & execution endpoints
  const wfTakes = WORKFLOW_NODE_TAKES_RE.exec(path)
  if (wfTakes && method === 'GET') {
    if (!studio.workflowStore)
      throw new HttpError(503, 'STUDIO_WORKFLOW_OFF', 'workflow store is not available')
    sendJson(res, 200, await studio.workflowStore.listNodeTakes(
      uid, wfTakes[1]!, wfTakes[2]!, url.searchParams.get('before') || undefined,
    ))
    return
  }
  const wfSelect = WORKFLOW_NODE_SELECT_RE.exec(path)
  if (wfSelect && method === 'POST') {
    if (!studio.workflowStore)
      throw new HttpError(503, 'STUDIO_WORKFLOW_OFF', 'workflow store is not available')
    const body = bodyRecord(await readJsonBody(req))
    const takeId = typeof body.takeId === 'string' ? body.takeId : ''
    sendJson(res, 200, await studio.workflowStore.selectNodeTake(uid, wfSelect[1]!, wfSelect[2]!, takeId))
    return
  }

  const wfMatch = WORKFLOW_RE.exec(path)
  if (wfMatch) {
    if (!studio.workflowStore)
      throw new HttpError(503, 'STUDIO_WORKFLOW_OFF', 'workflow store is not available')
    const [, wfProjectId, wfAction] = wfMatch
    if (!wfAction && method === 'GET') {
      sendJson(res, 200, await studio.workflowStore.getGraph(uid, wfProjectId!))
      return
    }
    if (!wfAction && method === 'PATCH') {
      const body = validateWorkflowPatchKeys(bodyRecord(await readJsonBody(req))) as WorkflowGraphPatch
      sendJson(res, 200, await studio.workflowStore.patchGraph(uid, wfProjectId!, body))
      return
    }
    if (wfAction === 'apply-template' && method === 'POST') {
      const body = bodyRecord(await readJsonBody(req))
      const templateId = typeof body.templateId === 'string' ? body.templateId : ''
      const replace = body.replace !== false
      sendJson(
        res,
        200,
        await studio.workflowStore.applyTemplate(uid, wfProjectId!, templateId, replace),
      )
      return
    }
    if (wfAction === 'run' && method === 'POST') {
      if (!studio.pool || !studio.providers)
        throw new HttpError(503, 'STUDIO_ORCHESTRATOR_OFF', 'workflow runner is not configured')
      const body = bodyRecord(await readJsonBody(req))
      const mode =
        body.mode === 'single' || body.mode === 'downstream' || body.mode === 'dirty'
          ? body.mode
          : 'dirty'
      const nodeId = typeof body.nodeId === 'string' ? body.nodeId : undefined
      const nodeIds = Array.isArray(body.nodeIds)
        ? body.nodeIds.filter((x): x is string => typeof x === 'string')
        : undefined
      const result = await enqueueWorkflowRun({
        pool: studio.pool,
        store: studio.workflowStore,
        providers: studio.providers,
        creative: studio.creative,
        userId: uid,
        projectId: wfProjectId!,
        mode,
        nodeId,
        nodeIds,
        restrictToNodeIds: body.restrictToNodeIds === true,
      })
      studio.orchestrator?.kick(wfProjectId!)
      sendJson(res, 202, result)
      return
    }
  }

  // OCV5-1378: Live SSE Director Copilot endpoints
  const dirMatch = DIRECTOR_ROUTE_RE.exec(path)
  if (dirMatch) {
    if (!studio.workflowStore || !studio.pool)
      throw new HttpError(503, 'STUDIO_WORKFLOW_OFF', 'director workflow store is not available')
    const [, dirProjectId, dirAction] = dirMatch
    if (dirAction === 'turns' && method === 'GET') {
      const turns = await studio.workflowStore.listDirectorTurns(uid, dirProjectId!)
      sendJson(res, 200, { turns })
      return
    }
    if (dirAction === 'stream' && method === 'POST') {
      // Up to 24k document characters + 8k instruction + canvas references (UTF-8).
      // Media bytes still go exclusively through the bounded project upload route.
      const body = bodyRecord(await readJsonBody(req, DIRECTOR_BODY_BYTES))
      const text = typeof body.text === 'string' ? body.text.trim() : ''
      if (!text) throw new HttpError(400, 'BAD_REQUEST', 'text is required')
      const references = Array.isArray(body.references)
        ? (body.references as DirectorReference[])
        : Array.isArray(body.selectedNodeIds)
          ? body.selectedNodeIds
              .filter((id): id is string => typeof id === 'string')
              .map((id) => ({ key: `node:${id}`, kind: 'node', label: id, nodeId: id }))
          : []
      if (isHttpDisconnected(req, res)) return
      const release = tracker.begin('studio', res)
      const ac = new AbortController()
      const onClose = () => ac.abort()
      req.on('close', onClose)
      res.on('close', onClose)
      try {
        await streamStudioDirector({
          req,
          res,
          pool: studio.pool,
          store: studio.workflowStore,
          blobs: studio.blobs,
          providers: studio.providers,
          creative: studio.creative,
          grok: studio.grok,
          catalog: studio.catalog,
          userId: uid,
          userRole: user.role,
          projectId: dirProjectId!,
          text,
          model: typeof body.model === 'string' && body.model.trim() ? body.model.trim() : undefined,
          references,
          signal: ac.signal,
          kick: (pid) => studio.orchestrator?.kick(pid),
        })
      } finally {
        req.off('close', onClose)
        res.off('close', onClose)
        release()
      }
      return
    }
  }

  if (path === '/projects' && method === 'GET') {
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
  if (path === '/projects' && method === 'POST') {
    sendJson(res, 201, {
      project: await studio.store.createProject(
        uid,
        projectFields(bodyRecord(await readJsonBody(req))),
      ),
    })
    return
  }

  if (path === '/music/search' && method === 'GET') {
    const id = url.searchParams.get('provider') ?? ''
    const source = studio.providers?.get(id)
    if (!source || source.kind !== 'music' || !source.search)
      throw new HttpError(400, 'BAD_REQUEST', 'provider is not a music source')
    if (source.status(user).state !== 'ready')
      throw new HttpError(409, 'STUDIO_MUSIC_UNAVAILABLE', 'this music source is not available')
    sendJson(res, 200, await source.search(user, musicQuery(url.searchParams)))
    return
  }
  if (path === '/music/tracks' && method === 'POST') {
    // My Music (0329): the uploader states they own the music or are licensed to use it.
    if (url.searchParams.get('rights') !== 'own_or_licensed')
      throw new HttpError(
        400,
        'MUSIC_RIGHTS_REQUIRED',
        'confirm you own this music or are licensed to use it',
      )
    const title = (url.searchParams.get('title') ?? '').trim()
    if (!title || title.length > 200)
      throw new HttpError(400, 'BAD_REQUEST', 'title must be 1..200 chars')
    const note = (url.searchParams.get('note') ?? '').trim().slice(0, 300)
    const mime = String(req.headers['content-type'] ?? '')
      .split(';', 1)[0]!
      .trim()
      .toLowerCase()
    if (!MUSIC_AUDIO_TYPES.has(mime) || !UPLOAD_TYPES[mime])
      throw new HttpError(415, 'STUDIO_UNSUPPORTED_MEDIA', 'upload an MP3 or WAV file')
    if (isHttpDisconnected(req, res)) return
    const release = tracker.begin('studio', res)
    try {
      const body = await readUpload(req)
      if (!UPLOAD_TYPES[mime]!(body))
        throw new HttpError(
          415,
          'STUDIO_UNSUPPORTED_MEDIA',
          'the file is not the audio type it claims',
        )
      const trackId = randomUUID()
      const stored = await studio.blobs
        .put({
          userId: BigInt(uid),
          mime,
          maxBytes: body.length,
          source: body,
          ref: { kind: 'upload', id: trackId },
        })
        .catch(mapStoreError)
      const track = await studio.store
        .addUserTrack(uid, {
          id: trackId,
          title,
          blobSha: stored.sha,
          mime,
          rights: {
            statement: 'own_or_licensed',
            acceptedAt: new Date().toISOString(),
            ...(note ? { note } : {}),
          },
          // M1 follow-up: the real length, so length filters, the editor and compose can use it.
          durationMs: audioDurationMs(mime, body),
        })
        .catch(async (err) => {
          // No row holds the audio then: give the bytes back instead of leaving an orphan ref.
          await studio.blobs.dropRefs(BigInt(uid), { kind: 'upload', id: trackId }).catch(() => {})
          throw err
        })
      sendJson(res, 201, { track })
      return
    } finally {
      release()
    }
  }
  const projectMusic = PROJECT_MUSIC_RE.exec(path)
  if (
    projectMusic &&
    ((!projectMusic[2] && method === 'POST') || (projectMusic[2] && method === 'PUT'))
  ) {
    if (!studio.orchestrator)
      throw new HttpError(503, 'STUDIO_ORCHESTRATOR_OFF', 'the director agent is not running')
    const body = bodyRecord(await readJsonBody(req))
    if (projectMusic[2]) {
      sendJson(res, 200, {
        musicEdit: await studio.orchestrator.setMusicEdit(uid, projectMusic[1]!, body),
      })
    } else {
      sendJson(res, 202, await studio.orchestrator.selectMusic(uid, projectMusic[1]!, body))
    }
    return
  }

  const narration = VOICE_NARRATION_RE.exec(path)
  if (narration && method === 'POST') {
    if (!studio.orchestrator)
      throw new HttpError(503, 'STUDIO_ORCHESTRATOR_OFF', 'the director agent is not running')
    sendJson(res, 200, await studio.orchestrator.useVoiceForNarration(uid, narration[1]!))
    return
  }
  // OCV5-591 A2-1b-2: annotations.
  const annotation = ANNOTATION_RE.exec(path)
  if (annotation) {
    if (!studio.orchestrator)
      throw new HttpError(503, 'STUDIO_ORCHESTRATOR_OFF', 'the director agent is not running')
    const api = studio.orchestrator.annotations
    const id = annotation[1]!
    const act = annotation[2]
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
    return
  }
  const takeSelect = TAKE_SELECT_RE.exec(path)
  if (takeSelect && method === 'POST') {
    if (!studio.orchestrator)
      throw new HttpError(503, 'STUDIO_ORCHESTRATOR_OFF', 'the director agent is not running')
    sendJson(res, 200, await studio.orchestrator.selectTake(uid, takeSelect[1]!))
    return
  }

  const project = PROJECT_RE.exec(path)
  if (!project) throw notFound()
  const projectId = project[1]!
  const action = project[2]
  if (!action && method === 'GET') {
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
  if (!action && method === 'PATCH') {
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
  if (!action && method === 'DELETE') {
    await studio.store.deleteProject(uid, projectId)
    sendJson(res, 200, { ok: true })
    return
  }
  if ((action === 'pause' || action === 'resume' || action === 'cancel') && method === 'POST') {
    const updated = await studio.store.transition(uid, projectId, action)
    if (action === 'resume') studio.orchestrator?.kick(projectId)
    sendJson(res, 200, { project: updated })
    return
  }
  if ((action === 'creative' || action === 'creative-place') && method === 'POST') {
    if (!studio.creative?.allowed(uid) || !studio.orchestrator?.creative) throw notFound()
    const body = bodyRecord(await readJsonBody(req))
    sendJson(
      res,
      action === 'creative' ? 202 : 200,
      await studio.orchestrator.creative(uid, projectId, body, action === 'creative-place'),
    )
    return
  }
  if ((action === 'flow' || action === 'flow-apply') && method === 'POST') {
    if (!studio.orchestrator)
      throw new HttpError(503, 'STUDIO_ORCHESTRATOR_OFF', 'the director agent is not running')
    const body = bodyRecord(await readJsonBody(req))
    if (action === 'flow')
      sendJson(res, 202, await studio.orchestrator.generateFlow(uid, projectId, body))
    else sendJson(res, 200, await studio.orchestrator.applyFlow(uid, projectId, body))
    return
  }
  if (action === 'voices' && method === 'POST') {
    if (!studio.orchestrator)
      throw new HttpError(503, 'STUDIO_ORCHESTRATOR_OFF', 'the director agent is not running')
    sendJson(
      res,
      201,
      await studio.orchestrator.createVoice(uid, projectId, bodyRecord(await readJsonBody(req))),
    )
    return
  }
  if (action === 'annotations' && method === 'POST') {
    if (!studio.orchestrator)
      throw new HttpError(503, 'STUDIO_ORCHESTRATOR_OFF', 'the director agent is not running')
    sendJson(
      res,
      201,
      await studio.orchestrator.annotations.create(
        uid,
        projectId,
        bodyRecord(await readJsonBody(req)),
      ),
    )
    return
  }
  if (action === 'director-messages' && method === 'POST') {
    if (!studio.orchestrator)
      throw new HttpError(503, 'STUDIO_ORCHESTRATOR_OFF', 'the director agent is not running')
    sendJson(
      res,
      202,
      await studio.orchestrator.sendDirectorMessage(
        uid,
        projectId,
        bodyRecord(await readJsonBody(req)),
      ),
    )
    return
  }
  if (action === 'export' && method === 'POST') {
    if (!studio.orchestrator)
      throw new HttpError(503, 'STUDIO_ORCHESTRATOR_OFF', 'the director agent is not running')
    const out = await studio.orchestrator.requestExport(
      uid,
      projectId,
      bodyRecord(await readJsonBody(req)),
    )
    sendJson(res, 'reused' in out ? 200 : 202, out)
    return
  }
  if ((action === 'start' || action === 'approve') && method === 'POST') {
    if (!studio.orchestrator)
      throw new HttpError(503, 'STUDIO_ORCHESTRATOR_OFF', 'the director agent is not running')
    if (action === 'start') await studio.orchestrator.start(uid, projectId)
    else await studio.orchestrator.approve(uid, projectId)
    const view = await studio.store.projectView(uid, projectId)
    if (!view) throw notFound()
    sendJson(res, 200, view)
    return
  }
  if (action === 'uploads' && method === 'POST') {
    const mime = String(req.headers['content-type'] ?? '')
      .split(';', 1)[0]!
      .trim()
      .toLowerCase()
    const sniff = UPLOAD_TYPES[mime]
    if (!sniff) throw new HttpError(415, 'STUDIO_UNSUPPORTED_MEDIA', 'unsupported upload type')
    if (!(await studio.store.projectOwned(uid, projectId))) throw notFound()
    if (isHttpDisconnected(req, res)) return
    const release = tracker.begin('studio', res)
    try {
      const data = await readUpload(req)
      if (!sniff(data))
        throw new HttpError(415, 'STUDIO_UNSUPPORTED_MEDIA', 'content does not match its type')
      const rawName = String(req.headers['x-filename'] ?? '')
      let name = 'upload'
      try {
        name =
          decodeURIComponent(rawName)
            .replace(/\p{Cc}/gu, '')
            .slice(0, 200) || 'upload'
      } catch {
        /* keep default */
      }
      const assetId = randomUUID()
      const stored = await studio.blobs
        .put({
          userId: BigInt(uid),
          mime,
          maxBytes: data.length,
          source: data,
          ref: { kind: 'upload', id: assetId },
        })
        .catch(mapStoreError)
      try {
        const asset = await studio.store.addUploadAsset(uid, projectId, {
          assetId,
          name,
          blobSha: stored.sha,
          mime,
          bytes: stored.bytes,
        })
        sendJson(res, 201, { asset })
      } catch (err) {
        await studio.blobs.dropRefs(BigInt(uid), { kind: 'upload', id: assetId }).catch(() => {})
        throw err
      }
      return
    } finally {
      release()
    }
  }
  throw notFound()
}
