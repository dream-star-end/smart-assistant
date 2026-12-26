// One-off Flow jobs are project references. They use the existing queue, budget reservation,
// owner-bound blob store and provider job journal. Only an explicit pick creates a shot version.
import { randomUUID } from 'node:crypto'
import type { PoolClient } from 'pg'
import { z } from 'zod'
import { FLOW_LIMITS, FLOW_MODEL_CATALOG } from '../../flow/protocol.js'
import { HttpError } from '../../http/util.js'
import { addStudioBlobRef } from '../blobs.js'
import { STUDIO_FLOW_CHANNELS, flowVideoControls } from '../providers/flowCapabilities.js'
import type { MediaInput, MediaRequest } from '../providers/types.js'
import { STUDIO_VISUAL_PER_KIND } from '../queue.js'
import { type AdvanceDeps, dispatchRequest } from './advance.js'
import { selectProjectMedia } from './mediaSelection.js'

const uuid = z
  .string()
  .uuid()
  .transform((id) => id.toLowerCase())
const source = z.union([z.object({ assetId: uuid }).strict(), z.object({ takeId: uuid }).strict()])
const generate = z
  .object({
    requestId: uuid,
    targetShotId: uuid.optional(),
    mode: z.enum(['t2i', 'i2i', 'layers', 'svg', 't2v', 'i2v', 'r2v']),
    prompt: z.string().trim().max(FLOW_LIMITS.prompt_max_chars),
    model: z.string().min(1).max(64),
    aspect: z.enum(['16:9', '9:16', '1:1', '4:3', '3:4']),
    durationSec: z.number().int().positive().optional(),
    embedSvg: z.boolean().optional(),
    sources: z.array(source).max(FLOW_LIMITS.max_source_images),
    maxCredits: z.number().int().nonnegative().safe(),
  })
  .strict()
const apply = z.object({ assetId: uuid, shotId: uuid }).strict()
const invalid = () => new HttpError(400, 'STUDIO_FLOW_INPUT', 'invalid Flow input')
const gone = () => new HttpError(404, 'STUDIO_FLOW_GONE', 'project media not found')
const unavailable = () =>
  new HttpError(503, 'STUDIO_FLOW_UNAVAILABLE', 'requested Flow model unavailable')

function parseFlowRequest(body: unknown) {
  const parsed = generate.safeParse(body)
  if (!parsed.success) throw invalid()
  const input = parsed.data
  const { mode, aspect, sources, model, durationSec, prompt, embedSvg } = input
  if (mode !== 'layers' && prompt.length === 0) throw invalid()
  if (embedSvg !== undefined && mode !== 'svg') throw invalid()
  const video = mode === 'i2v' || mode === 'r2v' || mode === 't2v'
  const rule = FLOW_MODEL_CATALOG.find(
    (m) => m.id === model && m.kind === (video ? 'video' : 'image'),
  )
  if (!rule) throw invalid()
  if (video) {
    if (
      (aspect !== '16:9' && aspect !== '9:16') ||
      durationSec === undefined ||
      durationSec < rule.minDurationSec! ||
      durationSec > rule.maxDurationSec!
    )
      throw invalid()
    // The installed bridge CLI has discrete Veo lengths; Omni limits interpolation.
    const controls = flowVideoControls(model)
    if (controls?.durationStep && (durationSec - rule.minDurationSec!) % controls.durationStep) throw invalid()
    if (mode === 'i2v' && sources.length === 2 && durationSec > (controls?.maxEndFrameSec ?? 10)) throw invalid()
  } else if (durationSec !== undefined) {
    throw invalid()
  }
  if (mode === 'layers') {
    if (model !== 'nano3' || sources.length !== 1) throw invalid()
  } else if (mode === 'svg') {
    if (model !== 'nano3' || sources.length > FLOW_LIMITS.max_source_images) throw invalid()
  } else if (mode === 'i2i') {
    if (
      sources.length === 0 ||
      sources.length > (model === 'imagen4' ? 3 : FLOW_LIMITS.standard_max_source_images)
    )
      throw invalid()
  } else if (mode === 't2i' || mode === 't2v') {
    if (sources.length !== 0) throw invalid()
  } else if (mode === 'i2v') {
    if (sources.length === 0 || sources.length > 2) throw invalid()
  } else if (mode === 'r2v') {
    if (
      sources.length === 0 ||
      sources.length > (model === 'veo-lite' ? 3 : FLOW_LIMITS.standard_max_source_images)
    )
      throw invalid()
  }
  return { input, channel: STUDIO_FLOW_CHANNELS[rule.kind] }
}

export function parseStudioFlow(body: unknown) {
  const { input, channel } = parseFlowRequest(body)
  return { input, providerId: channel.id }
}

async function lockProject(c: PoolClient, uid: string, projectId: string) {
  const r = await c.query<{ status: string; reason: string | null }>(
    `SELECT status, settings->>'awaitingReason' AS reason FROM studio_projects
      WHERE id=$1 AND user_id=$2 AND deleted_at IS NULL FOR UPDATE`,
    [projectId, uid],
  )
  if (!r.rows[0]) throw new HttpError(404, 'STUDIO_NOT_FOUND', 'project not found')
  return r.rows[0]
}

async function lockShot(c: PoolClient, projectId: string, shotId: string) {
  const r = await c.query('SELECT 1 FROM studio_shots WHERE id=$1 AND project_id=$2 FOR UPDATE', [
    shotId,
    projectId,
  ])
  if (!r.rowCount) throw gone()
}

async function images(
  c: PoolClient,
  uid: string,
  projectId: string,
  input: z.infer<typeof generate>,
): Promise<MediaInput[]> {
  if (!input.sources.length) return []
  // Resolve only this project's IDs. Never accept a browser SHA, signed URL or provider job id.
  const rows = await c.query<{ ref: string; sha: string; mime: string; bytes: string }>(
    `SELECT s.ref, b.sha256 AS sha, b.mime, b.bytes::text AS bytes FROM (
       SELECT 'a:' || id::text AS ref, blob_sha FROM studio_assets
         WHERE project_id=$1 AND user_id=$2 AND id=ANY($3::uuid[]) AND kind <> 'voice'
       UNION ALL
       SELECT 't:' || id::text AS ref, blob_sha FROM studio_takes
         WHERE project_id=$1 AND id=ANY($4::uuid[]) AND owner_kind IN ('shot_frame','bible') AND status='succeeded'
     ) s JOIN studio_blobs b ON b.sha256=s.blob_sha
     WHERE EXISTS (SELECT 1 FROM studio_blob_refs WHERE user_id=$2 AND sha256=b.sha256)`,
    [
      projectId,
      uid,
      input.sources.flatMap((s) => ('assetId' in s ? [s.assetId] : [])),
      input.sources.flatMap((s) => ('takeId' in s ? [s.takeId] : [])),
    ],
  )
  return input.sources.map((s, i) => {
    const id = 'assetId' in s ? `a:${s.assetId}` : `t:${s.takeId}`
    const row = rows.rows.find((x) => x.ref === id)
    if (!row) throw gone()
    if (
      !['image/png', 'image/jpeg', 'image/webp'].includes(row.mime) ||
      Number(row.bytes) > FLOW_LIMITS.source_max_bytes
    )
      throw invalid()
    return {
      role:
        input.mode === 'i2v'
          ? i === 0
            ? 'first_frame'
            : 'last_frame'
          : input.mode === 'layers' || (input.mode === 'svg' && i === 0)
            ? 'source'
            : 'reference',
      blobSha: row.sha,
    }
  })
}

export async function queueStudioFlow(
  c: PoolClient,
  deps: AdvanceDeps | undefined,
  uid: string,
  projectId: string,
  body: unknown,
) {
  if (!deps) throw unavailable()
  const { input, channel } = parseFlowRequest(body)
  const providerId = channel.id
  const p = await lockProject(c, uid, projectId)
  // Under the project lock even a lost response/reload has just one reservation and one job.
  const prior = await c.query<{ id: string; same: boolean }>(
    `SELECT id::text AS id, (meta->'flow' = $4::jsonb) AS same FROM studio_assets
     WHERE project_id=$1 AND user_id=$2 AND kind='reference'
       AND meta->>'source'='google_flow' AND meta->'flow'->>'requestId'=$3 LIMIT 1`,
    [projectId, uid, input.requestId, JSON.stringify(input)],
  )
  if (prior.rows[0]) {
    if (!prior.rows[0].same)
      throw new HttpError(409, 'STUDIO_FLOW_CONFLICT', 'request id already used')
    return { assetId: prior.rows[0].id }
  }
  if (
    !['draft', 'planning', 'running', 'awaiting_user'].includes(p.status) ||
    (p.status === 'awaiting_user' && p.reason === 'provider_failure')
  )
    throw new HttpError(409, 'STUDIO_BAD_TRANSITION', 'project cannot generate right now')
  if (input.targetShotId) await lockShot(c, projectId, input.targetShotId)
  // Admit at most two waves per visual kind under the project lock. The queue
  // enforces actual per-user execution across projects, including canvas nodes.
  const maxPending = 2 * STUDIO_VISUAL_PER_KIND
  const active = await c.query(
    `SELECT 1 FROM studio_tasks t
       LEFT JOIN studio_workflow_nodes n ON t.kind='workflow_node'
         AND n.project_id=t.project_id AND n.id::text=t.payload->>'nodeId'
      WHERE t.project_id=$1 AND t.status IN ('queued','leased')
        AND CASE WHEN t.kind='workflow_node' THEN n.kind
                 WHEN t.kind='gen' THEN 'gen_' || split_part(t.payload #>> '{request,op}', '.', 1)
            END = $2
      LIMIT $3`,
    [projectId, channel.queueKind, maxPending],
  )
  if ((active.rowCount ?? 0) >= maxPending)
    throw new HttpError(409, 'STUDIO_FLOW_LIMIT', 'project queue full')
  const { mode, aspect, model, prompt, durationSec, embedSvg } = input
  const request: MediaRequest = {
    op:
      mode === 't2i'
        ? 'image.generate'
        : mode === 'i2i' || mode === 'layers'
          ? 'image.edit'
          : mode === 'svg'
            ? input.sources.length > 0
              ? 'image.edit'
              : 'image.generate'
            : mode === 't2v'
              ? 'video.from_text'
              : 'video.from_image',
    model,
    prompt,
    flow: { mode, aspect, ...(embedSvg !== undefined ? { embedSvg } : {}) },
    inputs: await images(c, uid, projectId, input),
    ...(durationSec !== undefined ? { durationSec } : {}),
  }
  const selected = selectProjectMedia(deps.providers, { id: uid }, request.op, undefined, {
    only: providerId,
    model,
  })
  if (
    !selected ||
    selected.model !== model ||
    selected.provider.status({ id: uid }).state !== 'ready'
  )
    throw unavailable()
  if (selected.provider.estimateMaxCost(request) > BigInt(input.maxCredits))
    throw new HttpError(409, 'STUDIO_FLOW_PRICE_CHANGED', 'quote exceeds the confirmed credits')
  const assetId = randomUUID()
  const assetName =
    Array.from(prompt).slice(0, 80).join('') ||
    (mode === 'layers' ? 'RGBA 图层拆解' : mode === 'svg' ? '分层 SVG 导出' : 'Google Flow')
  await c.query(
    `INSERT INTO studio_assets(id,project_id,user_id,kind,name,meta)
      VALUES($1,$2,$3,'reference',$4,$5::jsonb)`,
    [
      assetId,
      projectId,
      uid,
      assetName,
      JSON.stringify({ source: 'google_flow', flow: input }),
    ],
  )
  const result = await dispatchRequest(
    c,
    deps,
    { id: projectId, userId: uid },
    { ownerKind: 'bible', ownerId: assetId, op: request.op, exclude: [], only: providerId },
    request,
  )
  if (result === 'no_provider') throw unavailable()
  if (result === 'budget') throw new HttpError(409, 'STUDIO_BUDGET_EXCEEDED', 'budget exceeded')
  return { assetId }
}

// Never edit a previous take or book a second debit. Pin the blob and invoke the same locked
// adoption operation as Review (which explicitly treats an image as a new video request).
export async function applyStudioFlow(
  c: PoolClient,
  uid: string,
  projectId: string,
  body: unknown,
  select: (c: PoolClient, uid: string, takeId: string) => Promise<string>,
) {
  const parsed = apply.safeParse(body)
  if (!parsed.success) throw invalid()
  const { assetId, shotId } = parsed.data
  const p = await lockProject(c, uid, projectId)
  await lockShot(c, projectId, shotId)
  const prior = await c.query<{ id: string; current: boolean }>(
    `SELECT t.id::text AS id,
            (s.active_take_id=t.id OR s.spec->>'frameTakeId'=t.id::text) IS TRUE AS current
       FROM studio_takes t JOIN studio_shots s ON s.project_id=t.project_id AND s.id=t.owner_id
      WHERE t.project_id=$1 AND t.owner_id=$2 AND t.blob_sha IS NOT NULL
        AND t.owner_kind IN ('shot_frame','shot_video') AND t.meta->>'flowAssetId'=$3 LIMIT 1`,
    [projectId, shotId, assetId],
  )
  if (prior.rows[0]) {
    // A retry must not silently replace a newer edit, nor pretend the old take is still active.
    if (!prior.rows[0].current)
      throw new HttpError(409, 'STUDIO_FLOW_IN_HISTORY', 'choose the existing version in review')
    return { takeId: prior.rows[0].id }
  }
  if (!['running', 'awaiting_user', 'paused'].includes(p.status))
    throw new HttpError(409, 'STUDIO_BAD_TRANSITION', 'project cannot adopt right now')
  const source = await c.query<{ id: string; blob_sha: string; video: boolean }>(
    `SELECT t.id::text AS id,t.blob_sha,(t.provider='flow-video') AS video
       FROM studio_assets a JOIN studio_takes t ON t.owner_id=a.id AND t.project_id=a.project_id
      WHERE a.id=$1 AND a.user_id=$2 AND a.project_id=$3 AND a.kind='reference'
        AND a.meta->>'source'='google_flow' AND COALESCE(a.meta->>'mime', '') <> 'image/svg+xml'
        AND t.owner_kind='bible'
        AND t.provider IN ('flow-video','flow-image') AND t.status='succeeded'
        AND a.blob_sha=t.blob_sha ORDER BY t.version DESC LIMIT 1`,
    [assetId, uid, projectId],
  )
  const t = source.rows[0]
  if (!t) throw gone()
  const takeId = randomUUID()
  if (!(await addStudioBlobRef(c, BigInt(uid), t.blob_sha, { kind: 'take', id: takeId })))
    throw gone()
  await c.query(
    `INSERT INTO studio_takes(id,project_id,owner_kind,owner_id,version,provider,model,op,inputs,prompt,
                              status,blob_sha,meta,finished_at)
     SELECT $1,project_id,$2,$3,
            (SELECT COALESCE(MAX(version),0)+1 FROM studio_takes WHERE owner_kind=$2 AND owner_id=$3),
            provider,model,op,inputs,prompt,'succeeded',blob_sha,
            meta || jsonb_build_object('flowAssetId',$4::text),NOW()
     FROM studio_takes WHERE id=$5 AND project_id=$6`,
    [takeId, t.video ? 'shot_video' : 'shot_frame', shotId, assetId, t.id, projectId],
  )
  await select(c, uid, takeId)
  return { takeId }
}
