// Container-facing Media Studio internal gateway endpoints for `oc-studio` (OCV5-1392).
// Tenant = verified container identity only; shares `StudioHttpDeps` with `/api/studio/*`.
import { randomUUID } from 'node:crypto'
import { createReadStream } from 'node:fs'
import { copyFile, readFile, stat } from 'node:fs/promises'
import type { IncomingMessage, ServerResponse } from 'node:http'
import { join } from 'node:path'
import { pipeline } from 'node:stream/promises'
import { STUDIO_AGENT_INTERNAL_PREFIX } from '@openclaude/protocol'
import type { Pool } from 'pg'

import { ContainerIdentityError, type ContainerIdentityRepo, makeContainerRequestVerifier } from '../auth/containerIdentity.js'
import { HttpError, REQUEST_ID_HEADER, ensureRequestId, readJsonBody, sendJson, setSecurityHeaders } from '../http/util.js'
import { type CutoverInFlightTracker, defaultCutoverInFlightTracker } from '../logging/cutoverInFlight.js'
import { type Logger, rootLogger } from '../logging/logger.js'
import { StudioBlobTooLargeError, StudioQuotaError } from './blobs.js'
import { type AudioEnvelopeAnalysis, analyzeAudioEnvelope } from './compose/analyze.js'
import { STUDIO_UPLOAD_MAX_BYTES, type StudioHttpDeps, enrichCreativeCapabilities } from './studioCapabilities.js'
import { getStudioVoiceService, parseVoiceSearchQuery } from './voices/index.js'
import { audioDurationMs } from './music/audioLength.js'
import { MEDIA_KINDS, MEDIA_SELECTION_KEYS, type MusicQuery } from './providers/types.js'
import { enqueueWorkflowRun } from './workflow/runner.js'
import {
  type StudioWorkflowStore,
  type WorkflowGraphPatch,
  validateWorkflowPatchKeys,
} from './workflow/store.js'
import { WORKFLOW_NODE_SPECS } from './workflow/types.js'

export { STUDIO_AGENT_INTERNAL_PREFIX }

export interface StudioInternalDeps {
  identityRepo: ContainerIdentityRepo
  studio?: StudioHttpDeps
  pool?: Pool
  lookupUserRole?: (userId: string) => Promise<string | undefined>
  logger?: Logger
  tracker?: CutoverInFlightTracker
  pollStepMs?: number
}

export type StudioInternalHandler = (
  req: IncomingMessage,
  res: ServerResponse,
  ctx: { hostUuid: string; boundIp: string },
) => Promise<void>

const LONG_POLL_WINDOW_SEC = 25
const LONG_POLL_INTERVAL_MS = 800
const FLOW_DEFAULT_CREDITS = 600

const UUID_SEG = '[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}'
const PROJECT_RE = new RegExp(`^/projects/(${UUID_SEG})(?:/(start|approve|pause|resume|cancel|uploads|voices|export|annotations|flow|flow-apply|creative|creative-place|analyze))?$`)
const PROJECT_MUSIC_RE = new RegExp(`^/projects/(${UUID_SEG})/music(/edit)?$`)
const WORKFLOW_RE = new RegExp(`^/projects/(${UUID_SEG})/workflow(?:/(run|apply-template))?$`)
const WORKFLOW_SELECT_RE = new RegExp(`^/projects/(${UUID_SEG})/workflow/nodes/(${UUID_SEG})/select-take$`)
const TEMPLATE_RE = new RegExp(`^/templates(?:/(${UUID_SEG}))?$`)
const TAKE_SELECT_RE = new RegExp(`^/takes/(${UUID_SEG})/select$`)
const NARRATION_RE = new RegExp(`^/assets/(${UUID_SEG})/narration$`)
const ANNOTATION_RE = new RegExp(`^/annotations/(${UUID_SEG})(?:/(send|apply|reject))?$`)
const BLOB_RE = /^\/blobs\/([0-9a-f]{64})$/
const SHA_HEX_RE = /^[0-9a-f]{64}$/

const UPLOAD_SNIFFERS: Record<string, (b: Buffer) => boolean> = {
  'video/mp4': (b) =>
    b.length >= 16 &&
    b.toString('ascii', 4, 8) === 'ftyp' &&
    /^(?:isom|iso[2-9]|mp4[12]|avc1|M4V |MSNV)$/.test(b.toString('ascii', 8, 12)),
  'video/webm': (b) =>
    b.length >= 12 && b.readUInt32BE(0) === 0x1a45dfa3 && b.subarray(0, 128).includes('webm'),
  'image/png': (b) => b.length >= 8 && b.readUInt32BE(0) === 0x89504e47,
  'image/jpeg': (b) => b.length >= 3 && b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff,
  'image/webp': (b) => b.length >= 12 && b.toString('ascii', 0, 4) === 'RIFF' && b.toString('ascii', 8, 12) === 'WEBP',
  'audio/mpeg': (b) => b.length >= 3 && (b.toString('ascii', 0, 3) === 'ID3' || (b[0] === 0xff && (b[1]! & 0xe0) === 0xe0)),
  'audio/wav': (b) => b.length >= 12 && b.toString('ascii', 0, 4) === 'RIFF' && b.toString('ascii', 8, 12) === 'WAVE',
}
const ANALYZE_EXT_BY_MIME: Record<string, string> = {
  'video/mp4': 'mp4',
  'video/webm': 'webm',
  'audio/mpeg': 'mp3',
  'audio/wav': 'wav',
  'audio/ogg': 'ogg',
  'audio/flac': 'flac',
  'image/png': 'png',
  'image/jpeg': 'jpg',
  'image/webp': 'webp',
}
const ANALYZE_BUCKETS_RANGE = { lo: 1, hi: 4000 } as const
const MUSIC_AUDIO_MIMES = new Set(['audio/mpeg', 'audio/wav'])
const INFLIGHT_PROJECT_STATES = new Set(['planning', 'running', 'composing'])
const INFLIGHT_ITEM_STATES = new Set(['queued', 'running', 'pending'])
const NON_RETRYABLE_ERROR_CODES = new Set([
  'STUDIO_TOOL_OFF',
  'STUDIO_COMPOSE_OFF',
  'STUDIO_WORKFLOW_OFF',
  'STUDIO_ORCHESTRATOR_OFF',
  'STUDIO_PROVIDER_UNCONFIGURED',
])

const notFound = () => new HttpError(404, 'NOT_FOUND', 'not found')
const noWorkflow = () => new HttpError(503, 'STUDIO_WORKFLOW_OFF', 'workflow store is not available')
const noOrchestrator = () => new HttpError(503, 'STUDIO_ORCHESTRATOR_OFF', 'the director agent is not running')

interface RouteCtx {
  req: IncomingMessage
  res: ServerResponse
  url: URL
  sub: string
  method: string
  uid: string
  user: { id: string; role?: string }
  studio: StudioHttpDeps
  pool?: Pool
  tracker: CutoverInFlightTracker
  pollStep: number
}

const isHttpDisconnected = (req: IncomingMessage, res: ServerResponse): boolean =>
  res.destroyed || res.writableEnded || res.closed || Boolean(res.socket?.destroyed) || Boolean(req.destroyed && !req.complete)

function bodyRecord(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new HttpError(400, 'BAD_REQUEST', 'expected a JSON object')
  return value as Record<string, unknown>
}

function projectFields(body: Record<string, unknown>): Record<string, unknown> {
  const { settings, ...fields } = body
  if (settings !== undefined) {
    const nested = bodyRecord(settings)
    for (const key of MEDIA_SELECTION_KEYS) if (fields[key] === undefined && nested[key] !== undefined) fields[key] = nested[key]
  }
  return fields
}

function mapBlobError(err: unknown): never {
  if (err instanceof StudioQuotaError) throw new HttpError(413, 'STUDIO_QUOTA', 'media studio storage is full')
  if (err instanceof StudioBlobTooLargeError) throw new HttpError(413, 'STUDIO_UPLOAD_TOO_LARGE', err.message)
  throw err
}

async function readSniffedUpload(req: IncomingMessage, allowedMimes?: ReadonlySet<string>): Promise<{ mime: string; data: Buffer }> {
  const mime = String(req.headers['content-type'] ?? '').split(';', 1)[0]!.trim().toLowerCase()
  const sniff = UPLOAD_SNIFFERS[mime]
  if (!sniff || (allowedMimes && !allowedMimes.has(mime)))
    throw new HttpError(415, 'STUDIO_UNSUPPORTED_MEDIA', allowedMimes ? 'upload an MP3 or WAV file' : 'unsupported upload type')
  const declared = Number(req.headers['content-length'])
  if (!Number.isSafeInteger(declared) || declared <= 0) throw new HttpError(411, 'LENGTH_REQUIRED', 'Content-Length is required')
  if (declared > STUDIO_UPLOAD_MAX_BYTES) throw new HttpError(413, 'STUDIO_UPLOAD_TOO_LARGE', 'upload exceeds 25 MB')
  const chunks: Buffer[] = []
  let total = 0
  for await (const chunk of req) {
    const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)
    total += buf.length
    if (total > declared) throw new HttpError(400, 'BAD_REQUEST', 'body longer than Content-Length')
    chunks.push(buf)
  }
  if (total !== declared) throw new HttpError(400, 'BAD_REQUEST', 'body shorter than Content-Length')
  const data = Buffer.concat(chunks)
  if (!sniff(data)) throw new HttpError(415, 'STUDIO_UNSUPPORTED_MEDIA', 'content does not match its type')
  return { mime, data }
}

function parseMusicQuery(params: URLSearchParams): MusicQuery {
  const num = (k: string, lo: number, hi: number) => {
    const v = params.get(k)
    if (v === null || v === '') return undefined
    const x = Number(v)
    if (!Number.isFinite(x) || x < lo || x > hi) throw new HttpError(400, 'BAD_REQUEST', `${k} must be ${lo}..${hi}`)
    return x
  }
  const list = (k: string) => {
    const v = params.get(k)
    return v ? v.split(',').map((s) => s.trim()).filter((s) => s && s.length <= 20).slice(0, 12) : undefined
  }
  const vocals = params.get('vocals')
  return {
    ...(params.get('text') ? { text: params.get('text')!.slice(0, 100) } : {}),
    ...(list('moods') ? { moods: list('moods') } : {}),
    ...(list('genres') ? { genres: list('genres') } : {}),
    ...(num('bpmMin', 20, 300) !== undefined ? { bpmMin: num('bpmMin', 20, 300) } : {}),
    ...(num('bpmMax', 20, 300) !== undefined ? { bpmMax: num('bpmMax', 20, 300) } : {}),
    ...(num('minSec', 0, 1800) !== undefined ? { minSec: num('minSec', 0, 1800) } : {}),
    ...(num('maxSec', 0, 1800) !== undefined ? { maxSec: num('maxSec', 0, 1800) } : {}),
    ...(vocals === 'true' || vocals === 'false' ? { vocals: vocals === 'true' } : {}),
    ...(num('limit', 1, 50) !== undefined ? { limit: num('limit', 1, 50) } : {}),
    ...(params.get('cursor') ? { cursor: params.get('cursor')!.slice(0, 32) } : {}),
  }
}

async function loadProjectView(studio: StudioHttpDeps, uid: string, projectId: string): Promise<Record<string, unknown> | null> {
  const view = await studio.store.projectView(uid, projectId)
  if (!view) return null
  if (studio.workflowStore) {
    const [workflow, workflowTemplates] = await Promise.all([
      studio.workflowStore.getGraph(uid, projectId).catch(() => undefined),
      studio.workflowStore.listTemplates(uid).catch(() => undefined),
    ])
    if (workflow) view.workflow = workflow
    if (workflowTemplates) view.workflowTemplates = workflowTemplates
  }
  return view
}

function hasInFlightWork(view: Record<string, unknown>): boolean {
  const project = view.project as { status?: string } | undefined
  if (project?.status && INFLIGHT_PROJECT_STATES.has(project.status)) return true
  const takes = Array.isArray(view.takes) ? (view.takes as Array<{ status?: string }>) : []
  if (takes.some((t) => typeof t.status === 'string' && INFLIGHT_ITEM_STATES.has(t.status))) return true
  const wf = view.workflow as { nodes?: Array<{ status?: string }> } | undefined
  if (wf?.nodes?.some((n) => typeof n.status === 'string' && INFLIGHT_ITEM_STATES.has(n.status))) return true
  const assets = Array.isArray(view.assets) ? (view.assets as Array<{ meta?: Record<string, unknown> }>) : []
  return assets.some((a) => {
    const s = typeof a.meta?.status === 'string' ? a.meta.status : undefined
    const fs = a.meta?.flow && typeof a.meta.flow === 'object' ? (a.meta.flow as { status?: string }).status : undefined
    return (s !== undefined && INFLIGHT_ITEM_STATES.has(s)) || (fs !== undefined && INFLIGHT_ITEM_STATES.has(fs))
  })
}

function viewFingerprint(view: Record<string, unknown>): string {
  const p = view.project as { status?: string; rev?: number; updatedAt?: string } | undefined
  const takes = Array.isArray(view.takes)
    ? (view.takes as Array<{ id?: string; status?: string; blobSha?: string | null }>).map((t) => `${t.id}:${t.status}:${t.blobSha ?? ''}`)
    : []
  const wf = view.workflow as { nodes?: Array<{ id?: string; status?: string; progress?: number; activeTakeId?: string | null; lastError?: string | null }> } | undefined
  const nodes = (wf?.nodes ?? []).map((n) => `${n.id}:${n.status}:${n.progress ?? 0}:${n.activeTakeId ?? ''}:${n.lastError ?? ''}`)
  const assets = Array.isArray(view.assets)
    ? (view.assets as Array<{ id?: string; blobSha?: string | null; meta?: Record<string, unknown> }>).map((a) => `${a.id}:${a.blobSha ?? ''}:${String(a.meta?.status ?? '')}`)
    : []
  return JSON.stringify([p?.status, p?.rev, p?.updatedAt, takes, nodes, assets])
}

async function queryLightFingerprint(
  pool: Pool,
  uid: string,
  projectId: string,
): Promise<{ key: string; inFlight: boolean } | null> {
  const r = await pool.query<{
    status: string
    rev: number
    updated_at: string
    last_event_id: string
    active_tasks: number
    active_nodes: number
    active_takes: number
  }>(
    `SELECT p.status, p.rev, p.updated_at::text AS updated_at,
            (SELECT COALESCE(MAX(e.id), 0)::text FROM studio_events e WHERE e.project_id = p.id) AS last_event_id,
            (SELECT COUNT(*)::int FROM studio_tasks t WHERE t.project_id = p.id AND t.status IN ('queued', 'leased')) AS active_tasks,
            (SELECT COUNT(*)::int FROM studio_workflow_nodes n WHERE n.project_id = p.id AND n.status IN ('queued', 'running')) AS active_nodes,
            (SELECT COUNT(*)::int FROM studio_takes tk WHERE tk.project_id = p.id AND tk.status IN ('queued', 'running')) AS active_takes
       FROM studio_projects p
      WHERE p.id = $1 AND p.user_id = $2 AND p.deleted_at IS NULL`,
    [projectId, uid],
  )
  const row = r.rows[0]
  if (!row) return null
  return {
    key: `${row.status}:${row.rev}:${row.updated_at}:${row.last_event_id}:${row.active_tasks}:${row.active_nodes}:${row.active_takes}`,
    inFlight:
      INFLIGHT_PROJECT_STATES.has(row.status) ||
      row.active_tasks > 0 ||
      row.active_nodes > 0 ||
      row.active_takes > 0,
  }
}

function waitAbortable(ms: number, req: IncomingMessage, res: ServerResponse): Promise<void> {
  if (ms <= 0 || isHttpDisconnected(req, res)) return Promise.resolve()
  return new Promise((resolve) => {
    const done = () => {
      clearTimeout(timer)
      req.off('close', done)
      res.off('close', done)
      resolve()
    }
    const timer = setTimeout(done, ms)
    req.once('close', done)
    res.once('close', done)
  })
}

async function resolveUserRole(deps: StudioInternalDeps, uid: string): Promise<string | undefined> {
  if (deps.lookupUserRole) return deps.lookupUserRole(uid)
  const pool = deps.pool ?? deps.studio?.pool
  if (!pool) return undefined
  const row = await pool.query<{ role: string }>('SELECT role FROM users WHERE id = $1', [uid])
  return row.rows[0]?.role
}

async function handleStatusAndBlob(c: RouteCtx): Promise<boolean> {
  const { req, res, sub, method, uid, user, studio, pool, tracker } = c
  if (method === 'GET' && sub === '/status') {
    const providers = studio.providers?.describe(user) ?? {
      kinds: MEDIA_KINDS.map((kind) => ({ kind, state: 'unconfigured', reason: 'NO_PROVIDER', providers: [] })),
    }
    const [directorModels, templates, catalogCount] = await Promise.all([
      studio.directorModels ? studio.directorModels(user).catch(() => []) : Promise.resolve([]),
      studio.workflowStore ? studio.workflowStore.listTemplates(uid).catch(() => ({ builtins: [], mine: [] })) : Promise.resolve({ builtins: [], mine: [] }),
      pool
        ? pool
            .query<{ n: number }>('SELECT COUNT(*)::int AS n FROM studio_music_catalog WHERE active')
            .then((r) => r.rows[0]?.n ?? null)
            .catch(() => null)
        : Promise.resolve(null),
    ])
    if (catalogCount !== null) {
      const musicKind = providers.kinds.find((k) => k.kind === 'music')
      const catalog = musicKind?.providers.find((p) => p.id === 'music-catalog') as
        | (Record<string, unknown> & { id: string })
        | undefined
      if (catalog) {
        catalog.trackCount = catalogCount
        catalog.empty = catalogCount === 0
      }
    }
    await studio.creative?.prepareSound?.(uid)
    const creative = enrichCreativeCapabilities(studio, uid) ?? null
    sendJson(res, 200, { enabled: true, providers, directorModels, creative, templates, nodeKinds: Object.values(WORKFLOW_NODE_SPECS) })
    return true
  }
  if (method === 'GET' && sub === '/voices') {
    const query = parseVoiceSearchQuery(c.url.searchParams)
    const voiceService = getStudioVoiceService(studio)
    sendJson(res, 200, await voiceService.search({ user, ...query }))
    return true
  }
  const blobMatch = BLOB_RE.exec(sub)
  if (!blobMatch || method !== 'GET') return false
  if (isHttpDisconnected(req, res)) return true
  const release = tracker.begin('studio', res)
  try {
    const sha = blobMatch[1]!
    const file = (await studio.blobs.open(BigInt(uid), sha)) ?? (await studio.blobs.openCatalog(sha))
    if (!file) throw notFound()
    const info = await stat(file.path)
    if (!info.isFile() || info.size !== file.bytes) throw new HttpError(409, 'BLOB_INTEGRITY_FAILED', 'blob is unavailable')
    if (isHttpDisconnected(req, res)) return true
    res.statusCode = 200
    res.setHeader('Content-Type', file.mime)
    res.setHeader('Content-Length', String(file.bytes))
    res.setHeader('X-Content-SHA256', file.sha)
    res.setHeader('X-Content-Type-Options', 'nosniff')
    res.setHeader('Content-Disposition', 'attachment')
    await pipeline(createReadStream(file.path), res)
    return true
  } finally {
    release()
  }
}

async function handleTemplatesAndWorkflow(c: RouteCtx): Promise<boolean> {
  const { req, res, sub, method, uid, studio } = c
  const tpl = TEMPLATE_RE.exec(sub)
  if (tpl) {
    if (!studio.workflowStore) throw noWorkflow()
    if (!tpl[1] && method === 'GET') { sendJson(res, 200, await studio.workflowStore.listTemplates(uid)); return true }
    if (!tpl[1] && method === 'POST') {
      const body = bodyRecord(await readJsonBody(req))
      const template = await studio.workflowStore.saveTemplate(uid, {
        name: String(body.name ?? ''),
        description: typeof body.description === 'string' ? body.description : undefined,
        category: typeof body.category === 'string' ? body.category : undefined,
        projectId: typeof body.projectId === 'string' ? body.projectId : undefined,
        graph: body.graph && typeof body.graph === 'object' ? (body.graph as Parameters<StudioWorkflowStore['saveTemplate']>[1]['graph']) : undefined,
      })
      sendJson(res, 201, { template })
      return true
    }
    if (tpl[1] && method === 'DELETE') { await studio.workflowStore.deleteTemplate(uid, tpl[1]); sendJson(res, 200, { ok: true }); return true }
  }
  const wfSel = WORKFLOW_SELECT_RE.exec(sub)
  if (wfSel && method === 'POST') {
    if (!studio.workflowStore) throw noWorkflow()
    const body = bodyRecord(await readJsonBody(req))
    sendJson(res, 200, await studio.workflowStore.selectNodeTake(uid, wfSel[1]!, wfSel[2]!, typeof body.takeId === 'string' ? body.takeId : ''))
    return true
  }
  const wf = WORKFLOW_RE.exec(sub)
  if (!wf) return false
  if (!studio.workflowStore) throw noWorkflow()
  const [, pid, act] = wf
  if (!act && method === 'GET') sendJson(res, 200, await studio.workflowStore.getGraph(uid, pid!))
  else if (!act && method === 'PATCH')
    sendJson(res, 200, await studio.workflowStore.patchGraph(uid, pid!, validateWorkflowPatchKeys(bodyRecord(await readJsonBody(req))) as WorkflowGraphPatch))
  else if (act === 'apply-template' && method === 'POST') {
    const body = bodyRecord(await readJsonBody(req))
    sendJson(res, 200, await studio.workflowStore.applyTemplate(uid, pid!, typeof body.templateId === 'string' ? body.templateId : '', body.replace !== false))
  } else if (act === 'run' && method === 'POST') {
    if (!studio.pool || !studio.providers) throw new HttpError(503, 'STUDIO_ORCHESTRATOR_OFF', 'workflow runner is not configured')
    const body = bodyRecord(await readJsonBody(req))
    const mode = body.mode === 'single' || body.mode === 'downstream' || body.mode === 'dirty' ? body.mode : 'dirty'
    const nodeIds = Array.isArray(body.nodeIds) ? body.nodeIds.filter((x): x is string => typeof x === 'string') : undefined
    const result = await enqueueWorkflowRun({
      pool: studio.pool, store: studio.workflowStore, providers: studio.providers, creative: studio.creative, userId: uid, projectId: pid!, mode,
      nodeId: typeof body.nodeId === 'string' ? body.nodeId : undefined, nodeIds,
    })
    studio.orchestrator?.kick(pid!)
    sendJson(res, 202, result)
  } else return false
  return true
}

async function handleMusicAndAux(c: RouteCtx): Promise<boolean> {
  const { req, res, url, sub, method, uid, user, studio, tracker } = c
  if (sub === '/music/search' && method === 'GET') {
    const source = studio.providers?.get(url.searchParams.get('provider')?.trim() || 'music-catalog')
    if (!source || source.kind !== 'music' || !source.search) throw new HttpError(400, 'BAD_REQUEST', 'provider is not a music source')
    if (source.status(user).state !== 'ready') throw new HttpError(409, 'STUDIO_MUSIC_UNAVAILABLE', 'this music source is not available')
    sendJson(res, 200, await source.search(user, parseMusicQuery(url.searchParams)))
    return true
  }
  if (sub === '/music/tracks' && method === 'POST') {
    if (url.searchParams.get('rights') !== 'own_or_licensed')
      throw new HttpError(400, 'MUSIC_RIGHTS_REQUIRED', 'confirm you own this music or are licensed to use it')
    const title = (url.searchParams.get('title') ?? '').trim()
    if (!title || title.length > 200) throw new HttpError(400, 'BAD_REQUEST', 'title must be 1..200 chars')
    const note = (url.searchParams.get('note') ?? '').trim().slice(0, 300)
    if (isHttpDisconnected(req, res)) return true
    const release = tracker.begin('studio', res)
    try {
      const { mime, data } = await readSniffedUpload(req, MUSIC_AUDIO_MIMES)
      const trackId = randomUUID()
      const stored = await studio.blobs
        .put({ userId: BigInt(uid), mime, maxBytes: data.length, source: data, ref: { kind: 'upload', id: trackId } })
        .catch(mapBlobError)
      const track = await studio.store
        .addUserTrack(uid, {
          id: trackId, title, blobSha: stored.sha, mime, durationMs: audioDurationMs(mime, data),
          rights: { statement: 'own_or_licensed', acceptedAt: new Date().toISOString(), ...(note ? { note } : {}) },
        })
        .catch(async (err) => {
          await studio.blobs.dropRefs(BigInt(uid), { kind: 'upload', id: trackId }).catch(() => { /* ignore: best-effort orphan ref cleanup */ })
          throw err
        })
      sendJson(res, 201, { track })
      return true
    } finally { release() }
  }
  const pm = PROJECT_MUSIC_RE.exec(sub)
  if (pm && ((!pm[2] && method === 'POST') || (pm[2] && method === 'PUT'))) {
    if (!studio.orchestrator) throw noOrchestrator()
    const body = bodyRecord(await readJsonBody(req))
    if (pm[2]) sendJson(res, 200, { musicEdit: await studio.orchestrator.setMusicEdit(uid, pm[1]!, body) })
    else sendJson(res, 202, await studio.orchestrator.selectMusic(uid, pm[1]!, body))
    return true
  }
  const narr = NARRATION_RE.exec(sub)
  if (narr && method === 'POST') { if (!studio.orchestrator) throw noOrchestrator(); sendJson(res, 200, await studio.orchestrator.useVoiceForNarration(uid, narr[1]!)); return true }
  const sel = TAKE_SELECT_RE.exec(sub)
  if (sel && method === 'POST') { if (!studio.orchestrator) throw noOrchestrator(); sendJson(res, 200, await studio.orchestrator.selectTake(uid, sel[1]!)); return true }
  const ann = ANNOTATION_RE.exec(sub)
  if (!ann) return false
  if (!studio.orchestrator) throw noOrchestrator()
  const api = studio.orchestrator.annotations
  const [, id, act] = ann
  if (!act && method === 'PATCH') await api.update(uid, id!, bodyRecord(await readJsonBody(req)))
  else if (!act && method === 'DELETE') await api.remove(uid, id!)
  else if (act === 'send' && method === 'POST') await api.send(uid, id!)
  else if (act === 'apply' && method === 'POST') await api.apply(uid, id!)
  else if (act === 'reject' && method === 'POST') await api.reject(uid, id!)
  else throw notFound()
  sendJson(res, 200, { ok: true })
  return true
}

async function handleProjectUpload(c: RouteCtx, projectId: string): Promise<void> {
  const { req, res, uid, studio, tracker } = c
  if (!(await studio.store.projectOwned(uid, projectId))) throw notFound()
  if (isHttpDisconnected(req, res)) return
  const release = tracker.begin('studio', res)
  try {
    const { mime, data } = await readSniffedUpload(req)
    let name = 'upload'
    try { name = decodeURIComponent(String(req.headers['x-filename'] ?? '')).replace(/\p{Cc}/gu, '').slice(0, 200) || 'upload' } catch { /* keep default filename */ }
    const assetId = randomUUID()
    const stored = await studio.blobs
      .put({ userId: BigInt(uid), mime, maxBytes: data.length, source: data, ref: { kind: 'upload', id: assetId } })
      .catch(mapBlobError)
    try {
      sendJson(res, 201, { asset: await studio.store.addUploadAsset(uid, projectId, { assetId, name, blobSha: stored.sha, mime, bytes: stored.bytes }) })
    } catch (err) {
      await studio.blobs.dropRefs(BigInt(uid), { kind: 'upload', id: assetId }).catch(() => { /* ignore: best-effort orphan ref cleanup */ })
      throw err
    }
  } finally { release() }
}

function parseFrameRate(raw: unknown): number | null {
  if (typeof raw === 'number' && Number.isFinite(raw) && raw > 0) return Math.round(raw * 1000) / 1000
  if (typeof raw !== 'string' || !raw.trim()) return null
  const [nStr, dStr] = raw.trim().split('/')
  if (dStr !== undefined) {
    const num = Number(nStr)
    const den = Number(dStr)
    return Number.isFinite(num) && Number.isFinite(den) && num > 0 && den > 0 ? Math.round((num / den) * 1000) / 1000 : null
  }
  const direct = Number(raw)
  return Number.isFinite(direct) && direct > 0 ? Math.round(direct * 1000) / 1000 : null
}

function parseProbeSummary(raw: unknown) {
  const obj = raw && typeof raw === 'object' ? (raw as Record<string, unknown>) : {}
  const fmt = obj.format && typeof obj.format === 'object' ? (obj.format as Record<string, unknown>) : {}
  const streams = Array.isArray(obj.streams)
    ? obj.streams.filter((s): s is Record<string, unknown> => Boolean(s && typeof s === 'object'))
    : []
  const video = streams.find((s) => s.codec_type === 'video')
  const audio = streams.find((s) => s.codec_type === 'audio')
  let dur = Number(fmt.duration)
  if (!Number.isFinite(dur) || dur <= 0) {
    dur = 0
    for (const s of streams) {
      const sd = Number(s.duration)
      if (Number.isFinite(sd) && sd > dur) dur = sd
    }
  }
  if (dur <= 0 && typeof obj.durationSec === 'number' && Number.isFinite(obj.durationSec) && obj.durationSec > 0) {
    dur = obj.durationSec
  }
  const durationSec = Math.round(Math.max(0, dur) * 1000) / 1000
  const hasVideo = video ? true : Boolean(obj.hasVideo)
  const hasAudio = audio ? true : Boolean(obj.hasAudio)
  const rawW = Number(video?.width ?? obj.width)
  const rawH = Number(video?.height ?? obj.height)
  return {
    durationSec,
    width: hasVideo && Number.isFinite(rawW) && rawW > 0 ? Math.trunc(rawW) : null,
    height: hasVideo && Number.isFinite(rawH) && rawH > 0 ? Math.trunc(rawH) : null,
    fps: hasVideo ? (parseFrameRate(video?.avg_frame_rate) ?? parseFrameRate(video?.r_frame_rate) ?? parseFrameRate(obj.fps)) : null,
    hasVideo,
    hasAudio,
  }
}

async function resolveAnalyzeBlobSha(c: RouteCtx, projectId: string, body: Record<string, unknown>): Promise<string> {
  const { uid, studio, pool } = c
  if (body.blobSha !== undefined && body.blobSha !== null && String(body.blobSha).trim() !== '') {
    const sha = typeof body.blobSha === 'string' ? body.blobSha.trim().toLowerCase() : ''
    if (!SHA_HEX_RE.test(sha)) throw new HttpError(400, 'BAD_REQUEST', 'blobSha must be a 64-character hex sha256')
    return sha
  }
  const nodeId = typeof body.nodeId === 'string' ? body.nodeId.trim() : ''
  if (!nodeId) throw new HttpError(400, 'BAD_REQUEST', 'provide nodeId or blobSha')
  if (!studio.workflowStore) throw noWorkflow()
  const graph = await studio.workflowStore.getGraph(uid, projectId)
  const node = graph.nodes.find((n) => n.id === nodeId)
  if (!node) throw notFound()
  for (const cand of [node.outputData?.blobSha, node.config?.blobSha]) {
    if (typeof cand === 'string' && SHA_HEX_RE.test(cand.trim().toLowerCase())) return cand.trim().toLowerCase()
  }
  if (node.activeTakeId) {
    const view = await studio.store.projectView(uid, projectId).catch(() => null)
    const takes = Array.isArray(view?.takes) ? (view.takes as Array<{ id?: string; blobSha?: string | null }>) : []
    const takeSha = takes.find((t) => t.id === node.activeTakeId)?.blobSha
    if (typeof takeSha === 'string' && SHA_HEX_RE.test(takeSha.toLowerCase())) return takeSha.toLowerCase()
    if (pool) {
      const r = await pool.query<{ blob_sha: string | null }>('SELECT blob_sha FROM studio_takes WHERE id = $1 AND project_id = $2', [node.activeTakeId, projectId])
      const dbSha = r.rows[0]?.blob_sha
      if (typeof dbSha === 'string' && SHA_HEX_RE.test(dbSha.toLowerCase())) return dbSha.toLowerCase()
    }
  }
  throw new HttpError(409, 'STUDIO_NODE_NO_MEDIA', 'workflow node has no media blob to analyze')
}

async function readWaveformPcm(outDir: string, outputs: Array<{ path?: string }> | undefined): Promise<Buffer> {
  const primary = outputs?.[0]?.path
  if (typeof primary === 'string' && primary) {
    const buf = await readFile(primary).catch(() => null)
    if (buf) return buf
  }
  const wavePcm = await readFile(join(outDir, 'wave.pcm')).catch(() => null)
  if (wavePcm) return wavePcm
  return readFile(join(outDir, 'pcm.raw'))
}

async function handleProjectAnalyze(c: RouteCtx, projectId: string): Promise<void> {
  const { req, res, uid, studio, tracker } = c
  if (!(await studio.store.projectOwned(uid, projectId))) throw notFound()
  if (!studio.compose?.configured()) throw new HttpError(503, 'STUDIO_COMPOSE_OFF', 'compose sandbox is not configured')
  const body = bodyRecord(await readJsonBody(req))
  let buckets: number | undefined
  if (body.buckets !== undefined) {
    const b = Number(body.buckets)
    if (!Number.isInteger(b) || b < ANALYZE_BUCKETS_RANGE.lo || b > ANALYZE_BUCKETS_RANGE.hi)
      throw new HttpError(400, 'BAD_REQUEST', `buckets must be ${ANALYZE_BUCKETS_RANGE.lo}..${ANALYZE_BUCKETS_RANGE.hi}`)
    buckets = b
  }
  const blobSha = await resolveAnalyzeBlobSha(c, projectId, body)
  const file =
    (await studio.blobs.open(BigInt(uid), blobSha)) ??
    (studio.blobs.openCatalog ? await studio.blobs.openCatalog(blobSha) : null)
  if (!file) throw notFound()
  if (isHttpDisconnected(req, res)) return
  const release = tracker.begin('studio', res)
  const compose = studio.compose
  const jobId = `analyze-${randomUUID()}`
  try {
    const { inDir, outDir } = await compose.prepare(jobId)
    const inputName = `input.${ANALYZE_EXT_BY_MIME[file.mime] ?? 'bin'}`
    await copyFile(file.path, join(inDir, inputName))
    const probed = await compose.run(jobId, { op: 'probe', file: inputName })
    const probe = parseProbeSummary(probed.stdoutJson)
    let audio: AudioEnvelopeAnalysis | null = null
    if (probe.hasAudio && probe.durationSec > 0) {
      const waveRes = await compose.run(jobId, { op: 'waveform_pcm', file: inputName })
      const pcm = await readWaveformPcm(outDir, waveRes.outputs)
      audio = analyzeAudioEnvelope(pcm, probe.durationSec, buckets !== undefined ? { buckets } : undefined)
    }
    const suggestedTrim = audio
      ? { inSec: audio.suggestedTrimInSec, outSec: audio.suggestedTrimOutSec }
      : { inSec: 0, outSec: probe.durationSec }
    sendJson(res, 200, { projectId, blobSha, probe, audio, suggestedTrim })
  } finally {
    await compose.cleanup(jobId).catch(() => { /* ignore: best-effort compose sandbox cleanup */ })
    release()
  }
}

async function handleProjectRoutes(c: RouteCtx): Promise<void> {
  const { req, res, url, sub, method, uid, studio, tracker, pollStep } = c
  if (sub === '/projects' && method === 'GET') {
    const limit = url.searchParams.has('limit') ? Number(url.searchParams.get('limit')) : undefined
    sendJson(res, 200, await studio.store.listProjects(uid, { before: url.searchParams.get('before') ?? undefined, limit }))
    return
  }
  if (sub === '/projects' && method === 'POST') {
    sendJson(res, 201, { project: await studio.store.createProject(uid, projectFields(bodyRecord(await readJsonBody(req)))) })
    return
  }
  const proj = PROJECT_RE.exec(sub)
  if (!proj) throw notFound()
  const [, projectId, action] = proj
  if (!action && method === 'GET') {
    const waitRaw = Number(url.searchParams.get('wait') ?? '0')
    const waitSec = Number.isFinite(waitRaw) ? Math.max(0, Math.min(LONG_POLL_WINDOW_SEC, Math.floor(waitRaw))) : 0
    let view = await loadProjectView(studio, uid, projectId!)
    if (!view) throw notFound()
    if (waitSec > 0 && hasInFlightWork(view) && !isHttpDisconnected(req, res)) {
      const release = tracker.begin('studio', res)
      try {
        const deadline = Date.now() + waitSec * 1000
        if (c.pool) {
          const baseFp = await queryLightFingerprint(c.pool, uid, projectId!)
          if (baseFp) {
            let changed = false
            while (Date.now() < deadline && !isHttpDisconnected(req, res)) {
              await waitAbortable(Math.min(pollStep, deadline - Date.now()), req, res)
              if (isHttpDisconnected(req, res)) return
              const nextFp = await queryLightFingerprint(c.pool, uid, projectId!)
              if (!nextFp) throw notFound()
              if (nextFp.key !== baseFp.key || !nextFp.inFlight) {
                changed = true
                break
              }
            }
            if (changed) {
              const next = await loadProjectView(studio, uid, projectId!)
              if (!next) throw notFound()
              view = next
            }
          }
        } else {
          const baseline = viewFingerprint(view)
          while (Date.now() < deadline && !isHttpDisconnected(req, res)) {
            await waitAbortable(Math.min(pollStep, deadline - Date.now()), req, res)
            if (isHttpDisconnected(req, res)) return
            const next = await loadProjectView(studio, uid, projectId!)
            if (!next) throw notFound()
            view = next
            if (viewFingerprint(view) !== baseline || !hasInFlightWork(view)) break
          }
        }
      } finally { release() }
    }
    sendJson(res, 200, view)
    return
  }
  if (!action && method === 'PATCH') {
    const { expectedRev, ...fields } = bodyRecord(await readJsonBody(req))
    const rev = expectedRev ?? (await studio.store.getProject(uid, projectId!))?.rev
    if (rev === undefined) throw notFound()
    sendJson(res, 200, { project: await studio.store.updateProject(uid, projectId!, Number(rev), projectFields(fields)) })
    return
  }
  if (!action && method === 'DELETE') { await studio.store.deleteProject(uid, projectId!); sendJson(res, 200, { ok: true }); return }
  if ((action === 'pause' || action === 'resume' || action === 'cancel') && method === 'POST') {
    const updated = await studio.store.transition(uid, projectId!, action)
    if (action === 'resume') studio.orchestrator?.kick(projectId!)
    sendJson(res, 200, { project: updated })
    return
  }
  if (action === 'uploads' && method === 'POST') { await handleProjectUpload(c, projectId!); return }
  if (method !== 'POST') throw notFound()
  if (action === 'analyze') { await handleProjectAnalyze(c, projectId!); return }
  if (action === 'creative' || action === 'creative-place') {
    if (!studio.creative?.allowed(uid) || !studio.orchestrator?.creative) throw new HttpError(503, 'STUDIO_TOOL_OFF', 'creative tool not configured')
    const raw = bodyRecord(await readJsonBody(req))
    const body = action === 'creative'
      ? { ...raw, requestId: typeof raw.requestId === 'string' && raw.requestId.trim() ? raw.requestId : randomUUID(), confirmed: raw.confirmed ?? true }
      : raw
    sendJson(res, action === 'creative' ? 202 : 200, await studio.orchestrator.creative(uid, projectId!, body, action === 'creative-place'))
    return
  }
  if (!studio.orchestrator) throw noOrchestrator()
  if (action === 'start' || action === 'approve') {
    if (action === 'start') await studio.orchestrator.start(uid, projectId!)
    else await studio.orchestrator.approve(uid, projectId!)
    const view = await loadProjectView(studio, uid, projectId!)
    if (!view) throw notFound()
    sendJson(res, 200, view)
  } else if (action === 'flow') {
    const raw = bodyRecord(await readJsonBody(req))
    const body = {
      ...raw,
      requestId: typeof raw.requestId === 'string' && raw.requestId.trim() ? raw.requestId : randomUUID(),
      sources: Array.isArray(raw.sources) ? raw.sources : [],
      maxCredits: raw.maxCredits ?? FLOW_DEFAULT_CREDITS,
    }
    sendJson(res, 202, await studio.orchestrator.generateFlow(uid, projectId!, body))
  } else if (action === 'flow-apply') sendJson(res, 200, await studio.orchestrator.applyFlow(uid, projectId!, bodyRecord(await readJsonBody(req))))
  else if (action === 'voices') sendJson(res, 201, await studio.orchestrator.createVoice(uid, projectId!, bodyRecord(await readJsonBody(req))))
  else if (action === 'annotations') sendJson(res, 201, await studio.orchestrator.annotations.create(uid, projectId!, bodyRecord(await readJsonBody(req))))
  else if (action === 'export') {
    const out = await studio.orchestrator.requestExport(uid, projectId!, bodyRecord(await readJsonBody(req)))
    sendJson(res, 'reused' in out ? 200 : 202, out)
  } else throw notFound()
}

export function makeStudioInternalHandler(deps: StudioInternalDeps): StudioInternalHandler {
  const log = (deps.logger ?? rootLogger).child({ subsys: 'studioInternal' })
  const verifyRequest = makeContainerRequestVerifier(deps.identityRepo)
  const pollStep = Math.max(50, deps.pollStepMs ?? LONG_POLL_INTERVAL_MS)

  return async function handle(req, res, ctx) {
    setSecurityHeaders(res)
    const requestId = ensureRequestId(req)
    res.setHeader(REQUEST_ID_HEADER, requestId)
    const url = new URL(req.url ?? '/', 'http://studio.internal')
    const sub = url.pathname.slice(STUDIO_AGENT_INTERNAL_PREFIX.length) || '/'
    const method = req.method ?? 'GET'
    const tracker = deps.tracker ?? deps.studio?.tracker ?? defaultCutoverInFlightTracker

    try {
      let identity
      try {
        identity = await verifyRequest(req, ctx)
      } catch (err) {
        if (err instanceof ContainerIdentityError) {
          log.warn('studio_identity_failed', { errcode: err.code })
          throw new HttpError(401, 'UNAUTHORIZED', 'container identity verification failed')
        }
        throw err
      }
      const uid = String(identity.userId)
      const studio = deps.studio
      const role = studio?.access.enabled ? await resolveUserRole(deps, uid) : undefined
      const user = { id: uid, ...(role ? { role } : {}) }
      if (!studio?.access.enabled || !studio.access.allows(user)) {
        if (method === 'GET' && sub === '/status') { sendJson(res, 200, { enabled: false, reason: 'STUDIO_NOT_ENABLED' }); return }
        throw new HttpError(403, 'STUDIO_NOT_ENABLED', 'Media Studio is not enabled for this account')
      }
      const rctx: RouteCtx = { req, res, url, sub, method, uid, user, studio, pool: deps.pool ?? studio.pool, tracker, pollStep }
      if (await handleStatusAndBlob(rctx)) return
      if (await handleTemplatesAndWorkflow(rctx)) return
      if (await handleMusicAndAux(rctx)) return
      await handleProjectRoutes(rctx)
    } catch (err) {
      if (res.headersSent || res.destroyed || res.writableEnded) return
      if (err instanceof HttpError) {
        sendJson(res, err.status, {
          error: {
            code: err.code,
            message: err.message,
            ...(NON_RETRYABLE_ERROR_CODES.has(err.code) ? { retryable: false } : {}),
            request_id: requestId,
          },
        })
        return
      }
      log.error('studio_internal_error', { err: err as Error, sub, method, requestId })
      sendJson(res, 500, { error: { code: 'INTERNAL_ERROR', message: 'internal server error', request_id: requestId } })
    }
  }
}
