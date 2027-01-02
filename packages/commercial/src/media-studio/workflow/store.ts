// OCV5-1378 Media Studio DAG workflow store: CRUD, legacy project auto-materialization,
// stale propagation, reusable templates, and live director turns persistence.

import { createHash, randomUUID } from 'node:crypto'
import { isDeepStrictEqual } from 'node:util'
import type { Pool, PoolClient } from 'pg'
import { HttpError } from '../../http/util.js'
import { readAudioMix } from '../compose/audioMix.js'
import { appendStudioEvent } from '../store.js'
import { readCaptionTrack } from './captionTrack.js'
import { readCut, readCutHistory, saveCut, validateCutShape, verifyHead } from './cutRevisions.js'
import { type MasterImport, planMaster, saveMaster, validateMasterPatch } from './externalMaster.js'
import { type DeliveryRequest, type FinalDelivery, pinDelivery } from './finalDelivery.js'
import { nodeFeature, requireFilmFeature, studioFilmFeatures } from './filmFeatures.js'
import { builtinTemplatesFor } from './templates.js'
import {
  DEFAULT_TIMELINE,
  type DirectorReference,
  type DirectorStep,
  type DirectorTurnRecord,
  WORKFLOW_NODE_SPECS,
  type WorkflowEdge,
  type WorkflowGraphView,
  type WorkflowNode,
  type WorkflowNodeKind,
  type WorkflowNodeStatus,
  type WorkflowTemplate,
  type WorkflowTimeline,
  collectDownstream,
  isWorkflowNodeKind,
  orderCompositionEdges,
  validateWorkflowDag,
} from './types.js'

const WORKFLOW_BOUNDS = { nodes: 80, edges: 200, templates: 50 } as const
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i
const ALLOWED_PATCH_KEYS = new Set([
  'upsertNodes',
  'deleteNodeIds',
  'upsertEdges',
  'deleteEdgeIds',
  'timeline',
  'autoStale',
  'expectedNodeIds',
  'finalDelivery',
  'importMaster',
  'expectedRevisionId',
  'restoreRevisionId',
])

export function validateWorkflowPatchKeys(raw: unknown): WorkflowGraphPatch {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    throw new HttpError(400, 'INVALID_PATCH', 'workflow patch 必须是 JSON 对象')
  }
  const unknown = Object.keys(raw as Record<string, unknown>).filter((k) => !ALLOWED_PATCH_KEYS.has(k))
  if (unknown.length > 0) {
    throw new HttpError(400, 'INVALID_PATCH', `包含未知的 workflow patch 字段: ${unknown.join(', ')}`)
  }
  validateMasterPatch(raw as WorkflowGraphPatch)
  const pin = (raw as WorkflowGraphPatch).finalDelivery
  if (pin !== undefined && (
    !pin || typeof pin !== 'object' || Object.keys(raw).length !== 1 ||
    ![pin.composeNodeId, pin.takeId, pin.revisionId].every(v => typeof v === 'string' && UUID_RE.test(v)) ||
    !(pin.previousTakeId === null || (typeof pin.previousTakeId === 'string' && UUID_RE.test(pin.previousTakeId)))
  )) throw new HttpError(400, 'INVALID_PATCH', '请单独提交定稿，附上合成、成片、剪辑版本及上一份定稿标识。')
  const expected = (raw as WorkflowGraphPatch).expectedNodeIds
  if (expected !== undefined && (!Array.isArray(expected) || expected.length > WORKFLOW_BOUNDS.nodes ||
    expected.some(id => typeof id !== 'string' || !UUID_RE.test(id)) || new Set(expected).size !== expected.length)) {
    throw new HttpError(400, 'INVALID_PATCH', '画布快照无效，请刷新后再试')
  }
  const { restoreRevisionId, expectedRevisionId } = raw as WorkflowGraphPatch
  if ((restoreRevisionId !== undefined && (typeof restoreRevisionId !== 'string' ||
       !UUID_RE.test(restoreRevisionId) || expectedRevisionId === undefined ||
       Object.keys(raw).some(k => !['restoreRevisionId','expectedRevisionId'].includes(k)))) ||
      (expectedRevisionId != null && (typeof expectedRevisionId !== 'string' || !UUID_RE.test(expectedRevisionId)))) {
    throw new HttpError(400, 'INVALID_PATCH', '剪辑版本参数无效')
  }
  return raw as WorkflowGraphPatch
}

const notFound = () => new HttpError(404, 'NOT_FOUND', 'not found')
const badReq = (msg: string) => new HttpError(400, 'STUDIO_WORKFLOW_INVALID', msg)

async function inTx<T>(pool: Pool, fn: (c: PoolClient) => Promise<T>): Promise<T> {
  const c = await pool.connect()
  try {
    await c.query('BEGIN')
    const out = await fn(c)
    await c.query('COMMIT')
    return out
  } catch (err) {
    await c.query('ROLLBACK').catch(() => {})
    throw err
  } finally {
    c.release()
  }
}

interface NodeDbRow {
  id: string
  project_id: string
  kind: WorkflowNodeKind
  label: string
  pos_x: number
  pos_y: number
  config: Record<string, unknown>
  status: WorkflowNodeStatus
  stale: boolean
  active_take_id: string | null
  output_data: Record<string, unknown> | null
  last_error: string | null
  progress: number
  progress_label: string
  group_id: string | null
  created_at: Date | string
  updated_at: Date | string
}

interface EdgeDbRow {
  id: string
  project_id: string
  source_node_id: string
  source_port: string
  target_node_id: string
  target_port: string
  created_at: Date | string
}

interface TurnDbRow {
  id: string
  project_id: string
  role: 'user' | 'assistant'
  text: string
  references_json: DirectorReference[]
  steps_json: DirectorStep[]
  status: 'streaming' | 'done' | 'failed' | 'canceled'
  model: string
  cost_credits: string
  created_at: Date | string
  updated_at: Date | string
}

function toIso(d: Date | string): string {
  return d instanceof Date ? d.toISOString() : String(d)
}

function mapNode(r: NodeDbRow): WorkflowNode {
  return {
    id: r.id,
    projectId: r.project_id,
    kind: r.kind,
    label: r.label,
    position: { x: Number(r.pos_x) || 0, y: Number(r.pos_y) || 0 },
    config: r.config && typeof r.config === 'object' ? r.config : {},
    status: r.status,
    stale: Boolean(r.stale),
    activeTakeId: r.active_take_id,
    outputData: r.output_data ?? null,
    lastError: r.last_error,
    progress: Number(r.progress) || 0,
    progressLabel: r.progress_label ?? '',
    groupId: r.group_id,
    createdAt: toIso(r.created_at),
    updatedAt: toIso(r.updated_at),
  }
}

function mapEdge(r: EdgeDbRow): WorkflowEdge {
  return {
    id: r.id,
    projectId: r.project_id,
    sourceNodeId: r.source_node_id,
    sourcePort: r.source_port,
    targetNodeId: r.target_node_id,
    targetPort: r.target_port,
    createdAt: toIso(r.created_at),
  }
}

function mapTurn(r: TurnDbRow): DirectorTurnRecord {
  return {
    id: r.id,
    projectId: r.project_id,
    role: r.role,
    text: r.text,
    references: Array.isArray(r.references_json) ? r.references_json : [],
    steps: Array.isArray(r.steps_json) ? r.steps_json : [],
    status: r.status,
    model: r.model,
    costCredits: String(r.cost_credits ?? '0'),
    createdAt: toIso(r.created_at),
    updatedAt: toIso(r.updated_at),
  }
}

export function normalizeTimeline(raw: unknown): WorkflowTimeline {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return { ...DEFAULT_TIMELINE }
  const obj = raw as Record<string, unknown>
  const clips = Array.isArray(obj.clips)
    ? obj.clips
        .filter((c): c is Record<string, unknown> => Boolean(c && typeof c === 'object'))
        .slice(0, 64)
        .map((c, idx) => {
          const durationSec = Math.max(0.5, Number(c.durationSec) || 5)
          const inSec = Math.max(0, Math.min(durationSec - 0.1, Number(c.inSec) || 0))
          const outSec = Math.max(inSec + 0.1, Math.min(durationSec, Number(c.outSec) || durationSec))
          return {
            id: typeof c.id === 'string' && c.id ? c.id.slice(0, 64) : `clip-${idx + 1}`,
            ...(typeof c.nodeId === 'string' ? { nodeId: c.nodeId } : {}),
            ...(typeof c.takeId === 'string' ? { takeId: c.takeId } : {}),
            ...(typeof c.blobSha === 'string' ? { blobSha: c.blobSha } : {}),
            label: typeof c.label === 'string' && c.label.trim() ? c.label.trim().slice(0, 80) : `片段 ${idx + 1}`,
            inSec: Math.round(inSec * 100) / 100,
            outSec: Math.round(outSec * 100) / 100,
            durationSec: Math.round(durationSec * 100) / 100,
            transition: (c.transition === 'fade' || c.transition === 'dissolve' ? c.transition : 'cut') as 'cut' | 'fade' | 'dissolve',
            volume: typeof c.volume === 'number' && Number.isFinite(c.volume) ? Math.max(0, Math.min(2, c.volume)) : 1,
          }
        })
    : []
  const audioTracks = Array.isArray(obj.audioTracks)
    ? obj.audioTracks
        .filter((a): a is Record<string, unknown> => Boolean(a && typeof a === 'object'))
        .slice(0, 60)
        .map((a, idx) => {
          const durationSec = Math.max(0.1, Number(a.durationSec) || 5)
          const rawIn = typeof a.inSec === 'number' && Number.isFinite(a.inSec) && a.inSec >= 0 ? Math.round(a.inSec * 100) / 100 : undefined
          const rawOut =
            typeof a.outSec === 'number' && Number.isFinite(a.outSec) && a.outSec > (rawIn ?? 0)
              ? Math.round(a.outSec * 100) / 100
              : undefined
          const kind = (a.kind === 'music' || a.kind === 'sfx' ? a.kind : 'voice') as 'voice' | 'music' | 'sfx'
          const mix = readAudioMix(a)
          // Preserve explicit boolean ducking; otherwise default music tracks to ducking ON
          // (unless duckDb === 0) so saved manual timelines inherit compose_cut sidechain ducking,
          // and honor explicit duckDb > 0 on SFX tracks.
          const ducking =
            typeof a.ducking === 'boolean'
              ? a.ducking
              : kind === 'music'
                ? mix.duckDb !== 0
                : kind === 'sfx'
                  ? (mix.duckDb ?? 0) > 0
                  : false
          return {
            id: typeof a.id === 'string' && a.id ? a.id.slice(0, 64) : `audio-${idx + 1}`,
            kind,
            ...(typeof a.nodeId === 'string' ? { nodeId: a.nodeId } : {}),
            ...(typeof a.takeId === 'string' ? { takeId: a.takeId } : {}),
            label: typeof a.label === 'string' && a.label.trim() ? a.label.trim().slice(0, 80) : `音轨 ${idx + 1}`,
            ...(typeof a.clipId === 'string' && a.clipId ? { clipId:a.clipId.slice(0,64) } : {}),
            ...(typeof a.clipOffsetSec === 'number' && Number.isFinite(a.clipOffsetSec) ? { clipOffsetSec:a.clipOffsetSec } : {}),
            startSec: Math.max(0, Number(a.startSec) || 0),
            durationSec,
            ...(rawIn !== undefined ? { inSec: rawIn } : {}),
            ...(rawOut !== undefined ? { outSec: rawOut } : {}),
            gain: typeof a.gain === 'number' && Number.isFinite(a.gain) ? Math.max(0, Math.min(2, a.gain)) : 1,
            ...mix,
            ducking,
            muted: Boolean(a.muted),
            fadeInSec: Math.max(0, Math.min(10, Number(a.fadeInSec) || 0)),
            fadeOutSec: Math.max(0, Math.min(10, Number(a.fadeOutSec) || 0)),
          }
        })
    : []
  const subtitles = obj.subtitles === 'srt' || obj.subtitles === 'none' ? obj.subtitles : 'burn'
  const resolution = obj.resolution === '720p' || obj.resolution === 'vertical' ? obj.resolution : '1080p'
  const composeNodeId = typeof obj.composeNodeId === 'string' && UUID_RE.test(obj.composeNodeId) ? obj.composeNodeId : undefined
  const editedBy =
    obj.editedBy === 'user' || obj.editedBy === 'agent' || obj.editedBy === 'editor_agent' ? obj.editedBy : undefined
  const editSummary =
    typeof obj.editSummary === 'string' && obj.editSummary.trim()
      ? obj.editSummary.trim().slice(0, 500)
      : undefined
  const editedAt =
    typeof obj.editedAt === 'string' && obj.editedAt.trim()
      ? obj.editedAt.trim().slice(0, 64)
      : undefined
  return {
    clips,
    audioTracks,
    subtitles,
    resolution,
    ...(composeNodeId ? { composeNodeId } : {}),
    ...(typeof obj.revisionId === 'string' && UUID_RE.test(obj.revisionId) ? { revisionId: obj.revisionId } : {}),
    ...(obj.audioMode === 'manual' || obj.audioMode === 'auto' ? { audioMode: obj.audioMode } : {}),
    ...(obj.clipMode === 'manual' || obj.clipMode === 'auto' ? { clipMode: obj.clipMode } : {}),
    ...(obj.exportMode === 'timeline' ? { exportMode: obj.exportMode } : {}),
    ...(typeof obj.clipAudioGainDb === 'number' && Number.isFinite(obj.clipAudioGainDb) ?
      {clipAudioGainDb: Math.max(-30,Math.min(0,obj.clipAudioGainDb))} : {}),
    ...(typeof obj.keepVideoAudio === 'boolean' ? { keepVideoAudio: obj.keepVideoAudio } : {}),
    ...(obj.captionTrack !== undefined ? { captionTrack: readCaptionTrack(obj.captionTrack) } : {}),
    ...(editedBy ? { editedBy } : {}),
    ...(editSummary ? { editSummary } : {}),
    ...(editedAt ? { editedAt } : {}),
  }
}

export interface WorkflowNodeUpsert {
  id?: string
  kind?: WorkflowNodeKind
  label?: string
  position?: { x: number; y: number }
  config?: Record<string, unknown>
  groupId?: string | null
  activeTakeId?: string | null
}

export interface WorkflowEdgeUpsert {
  id?: string
  sourceNodeId: string
  sourcePort: string
  targetNodeId: string
  targetPort: string
}

export interface WorkflowGraphPatch {
  importMaster?: MasterImport
  finalDelivery?: DeliveryRequest
  upsertNodes?: WorkflowNodeUpsert[]
  deleteNodeIds?: string[]
  upsertEdges?: WorkflowEdgeUpsert[]
  deleteEdgeIds?: string[]
  timeline?: WorkflowTimeline
  autoStale?: boolean
  /** Card snapshot: compare under the project lock before any graph mutation. */
  expectedNodeIds?: string[]
  expectedRevisionId?: string | null
  restoreRevisionId?: string
}

/** Short IDs belong only to new nodes in this request. Never treat an unknown
 * reference as an update, guess an existing node, or rewrite free-form text. */
function resolveLocalNodeIds(patch: WorkflowGraphPatch): WorkflowGraphPatch {
  const aliases = new Map<string, string>()
  for (const item of patch.upsertNodes ?? []) {
    const id = item.id
    if (!id || UUID_RE.test(id)) continue
    if (!item.kind || typeof id !== 'string' || !/^[a-zA-Z][a-zA-Z0-9_-]{0,63}$/.test(id)) {
      throw badReq('新节点可用字母开头的短标识，更新已有节点须使用完整 UUID。')
    }
    if (aliases.has(id)) throw badReq(`新节点的短标识重复：${id}`)
    aliases.set(id, randomUUID())
  }
  if (!aliases.size) return patch
  const ref = (id: string) => aliases.get(id) ?? id
  const timeline = patch.timeline
  return {
    ...patch,
    upsertNodes: patch.upsertNodes?.map(n => {
      const node = { ...n }
      if (node.id) node.id = ref(node.id)
      for (const k of ['videoOrder', 'audioOrder', 'cuesOrder']) {
        const order = node.config?.[k]
        if (Array.isArray(order)) node.config = { ...node.config, [k]: order.map(ref) }
      }
      return node
    }),
    upsertEdges: patch.upsertEdges?.map(e => ({
      ...e, sourceNodeId: ref(e.sourceNodeId), targetNodeId: ref(e.targetNodeId),
    })),
    ...(timeline && Array.isArray(timeline.clips) && Array.isArray(timeline.audioTracks) ? {
      timeline: {
        ...timeline,
        ...(timeline.composeNodeId ? { composeNodeId: ref(timeline.composeNodeId) } : {}),
        clips: timeline.clips.map(c => c?.nodeId ? { ...c, nodeId: ref(c.nodeId) } : c),
        audioTracks: timeline.audioTracks.map(t => t?.nodeId ? { ...t, nodeId: ref(t.nodeId) } : t),
      },
    } : {}),
  }
}

export class StudioWorkflowStore {
  constructor(
    private readonly pool: Pool,
    private readonly templateCreative?: Parameters<typeof builtinTemplatesFor>[1],
    // Only a worker already leased before a rollout change may finish its own
    // admitted editorial write. HTTP/CLI never construct this form of the store.
    private readonly admission: 'new' | 'leased' = 'new',
  ) {}

  private async ensureOwned(db: Pool | PoolClient, userId: string, projectId: string) {
    const r = await db.query<{
      id: string
      title: string
      brief: string
      aspect: string
      status: string
      settings: Record<string, unknown>
    }>(
      `SELECT id::text AS id, title, brief, aspect, settings, status
       FROM studio_projects WHERE id = $1 AND user_id = $2 AND deleted_at IS NULL`,
      [projectId, userId],
    )
    if (!r.rows[0]) throw notFound()
    return r.rows[0]
  }

  /**
   * Project legacy shots/assets/lines/takes onto a clean DAG when a project has no workflow
   * nodes yet. Idempotent and safe under concurrent calls via project FOR UPDATE lock.
   */
  private async materializeLegacyIfNeeded(
    c: PoolClient | Pool,
    projectId: string,
    project: { brief: string; aspect: string; status?: string; settings: Record<string, unknown> },
    projection?: Pick<WorkflowGraphView, 'nodes' | 'edges'>,
    newNodeIds?: ReadonlySet<string | undefined>,
  ): Promise<void> {
    if (project.settings.workflowMaterialized === true || project.status === 'planning') return
    const existing = await c.query<{ n: number }>(
      'SELECT COUNT(*)::int AS n FROM studio_workflow_nodes WHERE project_id = $1',
      [projectId],
    )
    if ((existing.rows[0]?.n ?? 0) > 0) return

    const [shots, lines, assets, takes] = await Promise.all([
      c.query<{ id: string; ordinal: number; spec: Record<string, unknown>; status: string; active_take_id: string | null }>(
        'SELECT id::text AS id, ordinal, spec, status, active_take_id::text AS active_take_id FROM studio_shots WHERE project_id = $1 ORDER BY ordinal',
        [projectId],
      ),
      c.query<{ id: string; shot_id: string | null; ordinal: number; text: string; active_take_id: string | null }>(
        'SELECT id::text AS id, shot_id::text AS shot_id, ordinal, text, active_take_id::text AS active_take_id FROM studio_lines WHERE project_id = $1 ORDER BY ordinal',
        [projectId],
      ),
      c.query<{ id: string; kind: string; name: string; blob_sha: string | null; meta: Record<string, unknown> }>(
        'SELECT id::text AS id, kind, name, blob_sha, meta FROM studio_assets WHERE project_id = $1 ORDER BY created_at LIMIT 12',
        [projectId],
      ),
      c.query<{ id: string; owner_kind: string; owner_id: string; status: string; blob_sha: string | null; model: string; provider: string }>(
        `SELECT id::text AS id, owner_kind, owner_id::text AS owner_id, status, blob_sha, model, provider
         FROM studio_takes WHERE project_id = $1 ORDER BY version DESC`,
        [projectId],
      ),
    ])

    // Nothing in legacy tables either: seed a clean 3-node starter chain if brief exists, else stay ready for template pick
    // Uploading a reference in an empty director conversation is not a request for a starter DAG.
    if (shots.rows.length === 0 && (project.status === 'running' || project.status === 'awaiting_user' ||
        (assets.rows.every(a => a.kind === 'upload') && !project.brief.trim()))) return

    // Use the same stable IDs on GET and on the first explicit edit/run.
    // Legacy source rows remain authoritative until that first transaction.
    const stableId = (key: string) => {
      const h = createHash('sha256').update(projectId + ':' + key).digest('hex')
      return [h.slice(0, 8), h.slice(8, 12), '4' + h.slice(13, 16), '8' + h.slice(17, 20), h.slice(20,32)].join('-')
    }
    const insertNode = async (n: {
      id?: string
      kind: WorkflowNodeKind
      label: string
      x: number
      y: number
      config: Record<string, unknown>
      status?: WorkflowNodeStatus
      activeTakeId?: string | null
    }) => {
      const source = n.config.lineId ?? n.config.shotId ?? n.config.assetId ?? 'base'
      const id = n.id ?? stableId(n.kind + ':' + String(source))
      if (projection) {
        projection.nodes.push({
          id, projectId, kind: n.kind, label: n.label.slice(0, 120), position: { x: n.x, y: n.y },
          config: n.config, status: n.status ?? 'idle', stale: false,
          activeTakeId: n.activeTakeId ?? null, outputData: null, lastError: null, progress: 0,
          progressLabel: '', groupId: null, createdAt: '', updatedAt: '',
        })
        return id
      }
      await c.query(
        `INSERT INTO studio_workflow_nodes(id, project_id, kind, label, pos_x, pos_y, config, status, active_take_id)
         VALUES ($1, $2, $3, $4, $5, $6, $7::jsonb, $8, $9)`,
        [id, projectId, n.kind, n.label.slice(0, 120), n.x, n.y, JSON.stringify(n.config), n.status ?? 'idle', n.activeTakeId ?? null],
      )
      return id
    }
    const insertEdge = async (sourceNodeId: string, sourcePort: string, targetNodeId: string, targetPort: string) => {
      const id = stableId([sourceNodeId, sourcePort, targetNodeId, targetPort].join(':'))
      if (projection) {
        projection.edges.push({ id, projectId, sourceNodeId, sourcePort, targetNodeId, targetPort })
        return
      }
      await c.query(
        `INSERT INTO studio_workflow_edges(id, project_id, source_node_id, source_port, target_node_id, target_port, created_at)
         VALUES ($1, $2, $3, $4, $5, $6, clock_timestamp()) ON CONFLICT DO NOTHING`,
        [id, projectId, sourceNodeId, sourcePort, targetNodeId, targetPort],
      )
    }

    const aspect = project.aspect === '9:16' || project.aspect === '1:1' ? project.aspect : '16:9'

    if (shots.rows.length === 0) {
      // A complete patch may be the first edit to a projected starter, or an
      // unrelated import into a fresh project. Only seed a referenced starter.
      if (newNodeIds) {
        const keys = ['source_prompt:base', 'gen_image:base', 'gen_video:base', 'compose_cut:base',
          ...assets.rows.map(a => 'source_asset:' + a.id)]
        if (!keys.some(key => newNodeIds.has(stableId(key)))) return
      }
      const pId = await insertNode({
        kind: 'source_prompt',
        label: '创意提示词',
        x: 60,
        y: 120,
        config: { text: project.brief.trim(), role: 'prompt' },
        status: project.brief.trim() ? 'succeeded' : 'idle',
      })
      const imgId = await insertNode({
        kind: 'gen_image',
        label: '主视觉首帧',
        x: 420,
        y: 120,
        config: {
          prompt: '',
          aspect,
          mode: 't2i',
          provider: typeof project.settings.imageProvider === 'string' ? project.settings.imageProvider : '',
          model: typeof project.settings.imageModel === 'string' ? project.settings.imageModel : '',
        },
      })
      const vidId = await insertNode({
        kind: 'gen_video',
        label: '动态镜头',
        x: 780,
        y: 120,
        config: {
          prompt: '',
          aspect,
          durationSec: 5,
          mode: 'i2v',
          provider: typeof project.settings.videoProvider === 'string' ? project.settings.videoProvider : '',
          model: typeof project.settings.videoModel === 'string' ? project.settings.videoModel : '',
        },
      })
      const cutId = await insertNode({
        kind: 'compose_cut',
        label: '成片合成',
        x: 1140,
        y: 120,
        config: { resolution: '1080p', subtitles: 'burn', ducking: true },
      })
      await insertEdge(pId, 'text', imgId, 'text')
      await insertEdge(imgId, 'image', vidId, 'image')
      await insertEdge(vidId, 'video', cutId, 'video')

      let assetY = 390
      for (const a of assets.rows.slice(0, 6)) {
        if (!a.blob_sha) continue
        await insertNode({
          kind: 'source_asset',
          label: a.name || '项目素材',
          x: 60,
          y: assetY,
          config: { assetId: a.id, blobSha: a.blob_sha, name: a.name,
            mediaKind: a.kind === 'voice' || String(a.meta?.mime).startsWith('audio/') ? 'audio'
              : String(a.meta?.mime).startsWith('video/') ? 'video' : 'image' },
          status: 'succeeded',
        })
        assetY += 220
      }
      return
    }

    // Legacy project with shots: build Prompt -> Frame -> Video -> Compose per shot
    const finalTake = takes.rows.find((t) => t.owner_kind === 'final' && t.status === 'succeeded')
    const musicTake = takes.rows.find((t) => t.owner_kind === 'music' && t.status === 'succeeded' &&
      (!project.settings.musicTakeId || t.id === project.settings.musicTakeId))
    const extras = lines.rows.length + (musicTake ? 2 : 1)
    const compact = shots.rows.length * 3 + extras > WORKFLOW_BOUNDS.nodes
    const asFrames = shots.rows.length * 2 + extras <= WORKFLOW_BOUNDS.nodes
    // A dense old film may not fit the node editor. Never silently persist a partial film.
    if (!projection && shots.rows.length + extras > WORKFLOW_BOUNDS.nodes) {
      throw badReq('分镜与配音超过单张画布容量，请分段编辑。原分镜和成片已保留。')
    }
    const composeId = await insertNode({
      kind: 'compose_cut',
      label: '多轨成片合成',
      x: 1160,
      y: Math.max(80, ((shots.rows.length - 1) * 260) / 2),
      config: { resolution: '1080p', subtitles: 'burn', ducking: true,
        videoOrder: shots.rows.map(s => stableId('gen_video:' + s.id)) },
      status: finalTake ? 'succeeded' : 'idle',
      activeTakeId: finalTake?.id ?? null,
    })

    for (let i = 0; i < shots.rows.length; i++) {
      const s = shots.rows[i]!
      const y = 40 + i * 260
      const spec = s.spec ?? {}
      const title = typeof spec.title === 'string' && spec.title.trim() ? spec.title.trim() : `镜头 ${String(s.ordinal + 1).padStart(2, '0')}`
      const action = typeof spec.action === 'string' ? spec.action : ''
      const framing = typeof spec.framing === 'string' ? spec.framing : ''
      const promptText = [framing, action].filter(Boolean).join('，') || title
      const durationSec = typeof spec.durationSec === 'number' && spec.durationSec > 0 ? spec.durationSec : 5

      const frameTakeId =
        (typeof spec.frameTakeId === 'string' ? spec.frameTakeId : null) ??
        takes.rows.find((t) => t.owner_kind === 'shot_frame' && t.owner_id === s.id && t.status === 'succeeded')?.id ??
        null
      const videoTake =
        takes.rows.find((t) => t.id === s.active_take_id && t.owner_kind === 'shot_video') ??
        takes.rows.find((t) => t.owner_kind === 'shot_video' && t.owner_id === s.id && t.status === 'succeeded') ??
        null

      const pId = compact ? null : await insertNode({
        kind: 'source_prompt',
        label: `${title} · 描述`,
        x: 40,
        y,
        config: { text: promptText, shotId: s.id },
        status: 'succeeded',
      })
      const imgId = !asFrames ? null : await insertNode({
        kind: 'gen_image',
        label: `${title} · 首帧`,
        x: 390,
        y,
        config: { prompt: promptText, aspect, mode: 't2i', shotId: s.id },
        status: frameTakeId ? 'succeeded' : 'idle',
        activeTakeId: frameTakeId,
      })
      const vidId = await insertNode({
        kind: 'gen_video',
        label: `${title} · 视频`,
        x: 760,
        y,
        config: { prompt: action || title, aspect, durationSec, mode: 'i2v', shotId: s.id,
          ...(!asFrames ? { frameTakeId } : {}) },
        status: videoTake ? 'succeeded' : 'idle',
        activeTakeId: videoTake?.id ?? null,
      })
      if (pId && imgId) await insertEdge(pId, 'text', imgId, 'text')
      if (imgId) await insertEdge(imgId, 'image', vidId, 'image')
      await insertEdge(vidId, 'video', composeId, 'video')
    }

    for (const [idx,line] of lines.rows.entries()) {
      const ttsId = await insertNode({
        kind: 'gen_tts',
        label: '旁白 ' + String(idx + 1).padStart(2, '0'),
        x: 760,
        y: 40 + (shots.rows.length + idx) * 260,
        config: { text: line.text, channel: 'minimax', speed: 1, lineId: line.id, shotId: line.shot_id },
        status: line.active_take_id ? 'succeeded' : 'idle',
        activeTakeId: line.active_take_id,
      })
      await insertEdge(ttsId, 'audio', composeId, 'audio')
    }
    if (musicTake) {
      const mId = await insertNode({
        kind: 'source_music',
        label: '项目配乐',
        x: 760,
        y: 40 + (shots.rows.length + lines.rows.length) * 260,
        config: { providerId: musicTake.provider, title: '当前配乐' },
        status: 'succeeded',
        activeTakeId: musicTake.id,
      })
      await insertEdge(mId, 'audio', composeId, 'audio')
    }
  }

  async getGraph(userId: string, projectId: string): Promise<WorkflowGraphView> {
    const project = await this.ensureOwned(this.pool, userId, projectId)
    const fast = await this.loadGraphTx(this.pool, projectId, project.settings)
    if (fast.nodes.length > 0 || project.settings?.workflowMaterialized === true) {
      return fast
    }
    await this.materializeLegacyIfNeeded(this.pool, projectId, project, fast)
    return fast
  }

  async loadTopology(db: Pool | PoolClient, projectId: string) {
    const [nodes, edges] = await Promise.all([
      db.query<NodeDbRow>(
        'SELECT * FROM studio_workflow_nodes WHERE project_id = $1 ORDER BY created_at, id',
        [projectId],
      ),
      db.query<EdgeDbRow>(
        'SELECT * FROM studio_workflow_edges WHERE project_id = $1 ORDER BY created_at, id',
        [projectId],
      ),
    ])
    const loaded = nodes.rows.map(mapNode)
    return { nodes: loaded, edges: orderCompositionEdges(loaded, edges.rows.map(mapEdge)) }
  }

  /** The caller holds the owned project's FOR UPDATE lock. Scheduling needs
   * only the current graph, not the timeline or up to 80 director messages. */
  async loadRunGraphTx(
    db: PoolClient,
    project: { id: string; brief: string; aspect: string; status?: string; settings: Record<string, unknown> },
  ) {
    const graph = await this.loadTopology(db, project.id)
    if (graph.nodes.length || project.settings.workflowMaterialized === true) return graph
    await this.materializeLegacyIfNeeded(db, project.id, project)
    return this.loadTopology(db, project.id)
  }

  async loadGraphTx(
    db: Pool | PoolClient,
    projectId: string,
    projectSettings?: Record<string, unknown>,
  ): Promise<WorkflowGraphView> {
    const [graph, turnsRes, projRes] = await Promise.all([
      this.loadTopology(db, projectId),
      db.query<TurnDbRow>(
        'SELECT * FROM studio_director_turns WHERE project_id = $1 ORDER BY created_at DESC, id DESC LIMIT 80',
        [projectId],
      ),
      projectSettings
        ? Promise.resolve({ rows: [{ settings: projectSettings }] })
        : db.query<{ settings: Record<string, unknown> }>(
            'SELECT settings FROM studio_projects WHERE id = $1',
            [projectId],
          ),
    ])
    const settings = projRes.rows[0]?.settings ?? {}
    const timeline = normalizeTimeline(settings.workflowTimeline)
    const cuts = graph.nodes.filter(n=>n.kind === 'compose_cut')
    let branchTimelines: Record<string,WorkflowTimeline> | undefined
    if (timeline.revisionId && (cuts.length > 1 ||
      (cuts.length === 1 && timeline.composeNodeId && timeline.composeNodeId !== cuts[0]!.id))) {
      const latest = await db.query<{compose_node_id:string;timeline:WorkflowTimeline}>(
        `SELECT DISTINCT ON (compose_node_id) compose_node_id, timeline FROM studio_cut_revisions
         WHERE project_id=$1 AND compose_node_id=ANY($2::uuid[])
         ORDER BY compose_node_id, created_at DESC, id DESC`, [projectId,cuts.map(n=>n.id)])
      branchTimelines = Object.fromEntries(latest.rows.map(row=>[row.compose_node_id,normalizeTimeline(row.timeline)]))
    }
    return {
      ...(branchTimelines ? {branchTimelines} : {}),
      ...graph,
      timeline,
      ...(timeline.revisionId ? { cutHistory: await readCutHistory(db, projectId) } : {}),
      directorTurns: turnsRes.rows.map(mapTurn).reverse(),
    }
  }

  async patchGraph(
    userId: string,
    projectId: string,
    patch: WorkflowGraphPatch,
    validateChanged?: (node: WorkflowNode, edges: WorkflowEdge[], settings: Record<string, unknown>) => void,
    manualSource?: 'user' | 'agent',
  ): Promise<{ nodes: WorkflowNode[]; edges: WorkflowEdge[]; timeline: WorkflowTimeline; cutHistory?: WorkflowGraphView['cutHistory']; branchTimelines?: WorkflowGraphView['branchTimelines']; staleNodeIds: string[]; finalDelivery?: FinalDelivery }> {
    validateWorkflowPatchKeys(patch)
    patch = resolveLocalNodeIds(patch)
    return inTx(this.pool, async (c) => {
      await c.query('SELECT id FROM studio_projects WHERE id = $1 AND user_id = $2 FOR UPDATE', [projectId, userId])
      const project = await this.ensureOwned(c, userId, projectId)
      const features = studioFilmFeatures(userId)
      if (patch.finalDelivery) {
        requireFilmFeature(features, 'revisions')
        const graph = await this.loadGraphTx(c, projectId, project.settings)
        const finalDelivery = await pinDelivery(c, projectId, userId, project.settings, graph.nodes, patch.finalDelivery)
        if ((project.settings.finalDelivery as FinalDelivery | undefined)?.takeId !== finalDelivery.takeId) {
          await appendStudioEvent(c, projectId, 'workflow.graph_updated', {
            nodeCount: graph.nodes.length, edgeCount: graph.edges.length, staleNodeIds: [],
            finalTakeId: finalDelivery.takeId,
          })
        }
        const { directorTurns: _turns, ...view } = graph
        return { ...view, staleNodeIds: [], finalDelivery }
      }
      const finishing = this.admission === 'leased' && patch.timeline?.editedBy === 'editor_agent'
      if (patch.restoreRevisionId || (patch.timeline && !finishing)) requireFilmFeature(features, 'revisions')
      const previous = normalizeTimeline(project.settings.workflowTimeline)
      verifyHead(previous, patch.expectedRevisionId !== undefined ? patch.expectedRevisionId : patch.timeline?.revisionId)
      if (patch.timeline) validateCutShape(patch.timeline)
      if (patch.importMaster) {
        requireFilmFeature(features, 'revisions')
        if (project.status !== 'draft' && project.status !== 'done')
          throw new HttpError(409, 'STUDIO_WORKFLOW_ACTIVE', '请在项目空闲且未取消时导入母版。')
        await this.materializeLegacyIfNeeded(c, projectId, project)
      } else if (patch.expectedNodeIds?.length || patch.timeline?.composeNodeId || patch.deleteNodeIds?.length ||
          patch.deleteEdgeIds?.length || patch.upsertEdges?.length || patch.upsertNodes?.length) {
        const ids = new Set((patch.upsertNodes ?? []).map(n => n.id))
        const fromExisting = patch.expectedNodeIds?.length || patch.deleteNodeIds?.length ||
          patch.deleteEdgeIds?.length || patch.upsertNodes?.some(n => n.id && !n.kind) ||
          patch.upsertEdges?.some(e => !ids.has(e.sourceNodeId) || !ids.has(e.targetNodeId)) ||
          (patch.timeline?.composeNodeId && !ids.has(patch.timeline.composeNodeId))
        // A first drag can send the complete {id, kind, position}; committing it
        // as a new graph would otherwise hide all other legacy shots and lines.
        await this.materializeLegacyIfNeeded(c, projectId, project, undefined, fromExisting ? undefined : ids)
      }

      const currentNodesRes = await c.query<NodeDbRow>(
        'SELECT * FROM studio_workflow_nodes WHERE project_id = $1',
        [projectId],
      )
      const currentEdgesRes = await c.query<EdgeDbRow>(
        'SELECT * FROM studio_workflow_edges WHERE project_id = $1 ORDER BY created_at, id',
        [projectId],
      )
      const nodeMap = new Map(currentNodesRes.rows.map((r) => [r.id, mapNode(r)]))
      const edgeMap = new Map(currentEdgesRes.rows.map((r) => [r.id, mapEdge(r)]))
      if (patch.expectedNodeIds && (patch.expectedNodeIds.length !== nodeMap.size ||
        patch.expectedNodeIds.some(id => !nodeMap.has(id)))) {
        throw new HttpError(409, 'STUDIO_GRAPH_CHANGED', '画布已变化，请核对最新节点后再操作，没有重复添加')
      }
      const master = patch.importMaster && patch.timeline
        ? await planMaster(c, projectId, userId, nodeMap, patch.timeline, patch.importMaster)
        : undefined
      if (master) patch = { ...patch, ...master.patch }
      const dirtySeeds = new Set<string>()
      const changedInputs = new Set<string>()

      // 1. Delete nodes first
      for (const delId of patch.deleteNodeIds ?? []) {
        if (typeof delId !== 'string' || !UUID_RE.test(delId)) continue
        if (nodeMap.has(delId)) {
          for (const e of [...edgeMap.values()]) {
            if (e.sourceNodeId === delId) {
              changedInputs.add(e.targetNodeId)
              edgeMap.delete(e.id)
            } else if (e.targetNodeId === delId) {
              edgeMap.delete(e.id)
            }
          }
          nodeMap.delete(delId)
        }
      }

      // 2. Delete edges
      for (const delEdgeId of patch.deleteEdgeIds ?? []) {
        if (typeof delEdgeId !== 'string' || !UUID_RE.test(delEdgeId)) continue
        const existing = edgeMap.get(delEdgeId)
        if (existing) {
          changedInputs.add(existing.targetNodeId)
          edgeMap.delete(delEdgeId)
        }
      }

      // 3. Upsert nodes
      const upsertedNodes: WorkflowNode[] = []
      for (const item of patch.upsertNodes ?? []) {
        const id = item.id && UUID_RE.test(item.id) ? item.id.toLowerCase() : randomUUID()
        const prev = nodeMap.get(id)
        if (!prev) {
          if (!isWorkflowNodeKind(item.kind)) throw badReq(`未知节点类型: ${String(item.kind)}`)
          const feature = nodeFeature(item.kind)
          if (feature) requireFilmFeature(features, feature)
          const spec = WORKFLOW_NODE_SPECS[item.kind]
          const created: WorkflowNode = {
            id,
            projectId,
            kind: item.kind,
            label: typeof item.label === 'string' && item.label.trim() ? item.label.trim().slice(0, 120) : spec.label,
            position: {
              x: Number(item.position?.x) || 0,
              y: Number(item.position?.y) || 0,
            },
            config: { ...spec.defaultConfig, ...(item.config && typeof item.config === 'object' ? item.config : {}) },
            status: 'idle',
            stale: false,
            activeTakeId: item.activeTakeId ?? null,
            outputData: null,
            lastError: null,
            progress: 0,
            progressLabel: '',
            groupId: typeof item.groupId === 'string' ? item.groupId.slice(0, 64) : null,
            createdAt: new Date().toISOString(),
            updatedAt: new Date().toISOString(),
          }
          nodeMap.set(id, created)
          upsertedNodes.push(created)
        } else {
          const config = item.config && typeof item.config === 'object' ? { ...prev.config, ...item.config } : prev.config
          // Compare the effective config. A partial patch or different JSONB key order is not a change.
          const configChanged = !isDeepStrictEqual(config, prev.config)
          const takeChanged =
            item.activeTakeId !== undefined && item.activeTakeId !== prev.activeTakeId
          if (takeChanged && (prev.status === 'queued' || prev.status === 'running')) {
            throw new HttpError(409, 'STUDIO_WORKFLOW_ACTIVE', '该镜头正在生成，完成后可切换版本。')
          }
          const updated: WorkflowNode = {
            ...prev,
            kind: item.kind && isWorkflowNodeKind(item.kind) ? item.kind : prev.kind,
            label: typeof item.label === 'string' && item.label.trim() ? item.label.trim().slice(0, 120) : prev.label,
            position: item.position
              ? { x: Number(item.position.x) || 0, y: Number(item.position.y) || 0 }
              : prev.position,
            config,
            groupId: item.groupId !== undefined ? (item.groupId ? item.groupId.slice(0, 64) : null) : prev.groupId,
            activeTakeId: item.activeTakeId !== undefined ? item.activeTakeId : prev.activeTakeId,
            stale: configChanged && prev.status === 'succeeded' ? true : prev.stale,
            updatedAt: new Date().toISOString(),
          }
          const feature = nodeFeature(updated.kind)
          if (feature && (prev.kind !== updated.kind || configChanged || takeChanged)) {
            requireFilmFeature(features, feature)
          }
          if (configChanged || takeChanged) dirtySeeds.add(id)
          nodeMap.set(id, updated)
          upsertedNodes.push(updated)
        }
      }

      if (nodeMap.size > WORKFLOW_BOUNDS.nodes) {
        throw badReq(`单项目最多支持 ${WORKFLOW_BOUNDS.nodes} 个工作流节点`)
      }

      // 4. Upsert edges
      for (const item of patch.upsertEdges ?? []) {
        if (!item.sourceNodeId || !item.targetNodeId || !item.sourcePort || !item.targetPort) {
          throw badReq('连线缺少节点或端口字段')
        }
        for (const endpoint of [item.sourceNodeId, item.targetNodeId]) {
          if (!nodeMap.has(endpoint)) {
            throw badReq(`连线引用了不存在的节点「${String(endpoint).slice(0, 64)}」，请在本次补丁中创建或使用已有节点 UUID。`)
          }
        }
        const duplicate = [...edgeMap.values()].find(
          (e) =>
            e.sourceNodeId === item.sourceNodeId &&
            e.sourcePort === item.sourcePort &&
            e.targetNodeId === item.targetNodeId &&
            e.targetPort === item.targetPort,
        )
        if (duplicate) continue
        const targetNode = nodeMap.get(item.targetNodeId)
        if (targetNode) {
          const feature = nodeFeature(targetNode.kind)
          if (feature) requireFilmFeature(features, feature)
          const portSpec = WORKFLOW_NODE_SPECS[targetNode.kind].inputs.find((p) => p.id === item.targetPort)
          // Single-input port replaces previous incoming edge cleanly (ComfyUI ergonomics)
          if (portSpec && !portSpec.multiple) {
            for (const existing of [...edgeMap.values()]) {
              if (existing.targetNodeId === item.targetNodeId && existing.targetPort === item.targetPort) {
                edgeMap.delete(existing.id)
              }
            }
          }
        }
        const id = item.id && UUID_RE.test(item.id) ? item.id.toLowerCase() : randomUUID()
        edgeMap.set(id, {
          id,
          projectId,
          sourceNodeId: item.sourceNodeId,
          sourcePort: item.sourcePort,
          targetNodeId: item.targetNodeId,
          targetPort: item.targetPort,
        })
        changedInputs.add(item.targetNodeId)
      }

      if (edgeMap.size > WORKFLOW_BOUNDS.edges) {
        throw badReq(`单项目最多支持 ${WORKFLOW_BOUNDS.edges} 条连线`)
      }

      // 5. Validate DAG acyclicity and port types
      const allNodes = [...nodeMap.values()]
      const allEdges = [...edgeMap.values()]
      const check = validateWorkflowDag(allNodes, allEdges)
      if (!check.ok) throw badReq(check.error)
      if (validateChanged) {
        const changed = new Set([...changedInputs, ...upsertedNodes.map(n => n.id)])
        for (const edge of patch.upsertEdges ?? []) {
          if (nodeMap.get(edge.sourceNodeId)?.kind === 'source_asset') changed.add(edge.sourceNodeId)
        }
        for (const node of allNodes) if (changed.has(node.id)) validateChanged(node, allEdges, project.settings ?? {})
      }

      // Keep input order from this proposal, not the random edge IDs used
      // by storage. Never rewrite an existing composition's manual order.
      const existingIds = new Set(currentNodesRes.rows.map(n => n.id))
      for (const n of upsertedNodes) {
        if (n.kind !== 'compose_cut' || existingIds.has(n.id)) continue
        const videoOrder = allEdges.filter(e => e.targetNodeId === n.id && e.targetPort === 'video').map(e => e.sourceNodeId)
        if (videoOrder.length > 1) n.config = { ...n.config, videoOrder }
      }

      // 6. Compute downstream stale propagation
      // A rewire invalidates the receiving node itself as well as its
      // dependents. Otherwise the director can display a stale film as done.
      const staleNodeIds = patch.autoStale === false ? [] : [...new Set([
        ...[...changedInputs].filter(id => nodeMap.get(id)?.status === 'succeeded'),
        ...collectDownstream([...dirtySeeds, ...changedInputs], allEdges).filter(id => nodeMap.has(id)),
      ])]
      const staleSet = new Set(staleNodeIds)
      for (const id of staleSet) {
        const n = nodeMap.get(id)
        if (n && n.status === 'succeeded') n.stale = true
      }

      // 7. Persist atomically
      const keepNodeIds = [...nodeMap.keys()]
      if (keepNodeIds.length === 0) {
        await c.query('DELETE FROM studio_workflow_nodes WHERE project_id = $1', [projectId])
        if (currentNodesRes.rows.length && patch.deleteNodeIds?.length) {
          // An intentionally cleared canvas is not an unconverted legacy project.
          await c.query(`UPDATE studio_projects SET rev=rev+1,
            settings=settings || '{"workflowMaterialized":true}'::jsonb,updated_at=NOW() WHERE id=$1`,[projectId])
        }
      } else {
        await c.query(
          'DELETE FROM studio_workflow_nodes WHERE project_id = $1 AND NOT (id = ANY($2::uuid[]))',
          [projectId, keepNodeIds],
        )
      }
      await Promise.all(
        upsertedNodes.map(async (n) => {
          const written = await c.query(
            `INSERT INTO studio_workflow_nodes(
               id, project_id, kind, label, pos_x, pos_y, config, status, stale, active_take_id, group_id, updated_at
             ) VALUES ($1,$2,$3,$4,$5,$6,$7::jsonb,$8,$9,$10,$11,NOW())
             ON CONFLICT (id) DO UPDATE SET
               kind = EXCLUDED.kind,
               label = EXCLUDED.label,
               pos_x = EXCLUDED.pos_x,
               pos_y = EXCLUDED.pos_y,
               config = EXCLUDED.config,
               stale = EXCLUDED.stale,
               active_take_id = EXCLUDED.active_take_id,
               group_id = EXCLUDED.group_id,
               updated_at = NOW()
             WHERE studio_workflow_nodes.project_id = EXCLUDED.project_id`,
            [
              n.id,
              projectId,
              n.kind,
              n.label,
              n.position.x,
              n.position.y,
              JSON.stringify(n.config),
              n.status,
              n.stale,
              n.activeTakeId,
              n.groupId,
            ],
          )
          if (written.rowCount !== 1) throw badReq('节点标识不可用，请刷新后重试。')
        }),
      )
      if (staleNodeIds.length > 0) {
        await c.query(
          `UPDATE studio_workflow_nodes SET stale = TRUE, updated_at = NOW()
           WHERE project_id = $1 AND id = ANY($2::uuid[]) AND status = 'succeeded'`,
          [projectId, staleNodeIds],
        )
      }

      // Sync edges
      const keepEdgeIds = [...edgeMap.keys()]
      if (keepEdgeIds.length === 0) {
        await c.query('DELETE FROM studio_workflow_edges WHERE project_id = $1', [projectId])
      } else {
        await c.query(
          'DELETE FROM studio_workflow_edges WHERE project_id = $1 AND NOT (id = ANY($2::uuid[]))',
          [projectId, keepEdgeIds],
        )
      }
      await Promise.all(
        // NOW() is constant for the whole transaction. Preserve input order inside
        // a multi-image edit too: the first image, not the lowest UUID, is the original.
        allEdges.map((e, index) =>
          c.query(
            `INSERT INTO studio_workflow_edges(id, project_id, source_node_id, source_port, target_node_id, target_port, created_at)
             VALUES ($1,$2,$3,$4,$5,$6,NOW() + $7::int * INTERVAL '1 microsecond')
             ON CONFLICT (project_id, source_node_id, source_port, target_node_id, target_port) DO NOTHING`,
            [e.id, projectId, e.sourceNodeId, e.sourcePort, e.targetNodeId, e.targetPort, index],
          ),
        ),
      )

      // Optional timeline persistence
      let timeline = previous
      if (patch.timeline || patch.restoreRevisionId) {
        const restored = patch.restoreRevisionId ? await readCut(c, projectId, patch.restoreRevisionId) : undefined
        timeline = normalizeTimeline(restored ?? patch.timeline)
        if (restored) {
          timeline.editedBy = manualSource ?? 'user'
          timeline.editSummary = '恢复历史剪辑'
          timeline.editedAt = new Date().toISOString()
        }
        if (previous.revisionId && patch.expectedRevisionId === undefined && !patch.timeline?.revisionId &&
            (previous.editedBy === 'user' || previous.editedBy === 'agent' || previous.captionTrack)) {
          throw new HttpError(409, 'STUDIO_REVISION_CHANGED', '已有手工剪辑，请先读取最新时间轴后再提交。')
        }
        if (timeline.composeNodeId && nodeMap.get(timeline.composeNodeId)?.kind !== 'compose_cut') {
          throw badReq('合成节点已更改，请重新打开精剪时间轴。')
        }
        if (
          (manualSource || timeline.editedBy !== 'editor_agent') &&
          (manualSource || timeline.captionTrack || timeline.clips.length > 0 || timeline.audioTracks.length > 0 ||
            timeline.audioMode === 'manual' || timeline.clipMode === 'manual')
        ) {
          timeline = {
            ...timeline,
            editedBy: manualSource ?? 'user',
            editedAt: new Date().toISOString(),
          }
        }
        timeline = await saveCut(c, projectId, previous, timeline, nodeMap, patch.restoreRevisionId)
        if (!master && timeline.revisionId !== previous.revisionId && timeline.composeNodeId) {
          await c.query(
            `UPDATE studio_workflow_nodes SET stale = TRUE, updated_at = NOW()
              WHERE project_id = $1 AND id = ANY($2::uuid[]) AND status = 'succeeded'`,
            [projectId, [timeline.composeNodeId]])
          if (!staleNodeIds.includes(timeline.composeNodeId)) staleNodeIds.push(timeline.composeNodeId)
        }
        await c.query(
          `UPDATE studio_projects
           SET settings = settings || jsonb_build_object('workflowTimeline', $2::jsonb),
               rev = rev + 1, updated_at = NOW()
           WHERE id = $1`,
          [projectId, JSON.stringify(timeline)],
        )
      }

      const imported = master && await saveMaster(c, projectId, userId, timeline, master.source)
      await appendStudioEvent(c, projectId, 'workflow.graph_updated', {
        ...(imported ? { importedTakeId: imported.takeId } : {}),
        nodeCount: nodeMap.size,
        edgeCount: edgeMap.size,
        staleNodeIds,
      })

      const fresh = await this.loadGraphTx(c, projectId, {
        ...project.settings,
        workflowTimeline: timeline,
      })
      const previousTakeId = patch.importMaster?.pinPreviousTakeId
      const finalDelivery = imported && previousTakeId !== undefined
        ? await pinDelivery(c, projectId, userId, { ...project.settings, workflowTimeline: timeline }, fresh.nodes, {
            composeNodeId: imported.composeNodeId, revisionId: imported.revisionId, takeId: imported.takeId, previousTakeId,
          })
        : undefined
      return {
        ...(finalDelivery ? { finalDelivery } : {}),
        nodes: fresh.nodes,
        edges: fresh.edges,
        timeline: fresh.timeline,
        ...(fresh.branchTimelines ? {branchTimelines:fresh.branchTimelines} : {}),
        ...(fresh.cutHistory ? { cutHistory: fresh.cutHistory } : {}),
        staleNodeIds,
      }
    })
  }

  /** The normal project snapshot is capped across all nodes. Page this node's playable
   * outputs only, never expose another shot's frames or provider inputs/metadata. */
  async listNodeTakes(userId: string, projectId: string, nodeId: string, before?: string) {
    if (before && !UUID_RE.test(before)) throw badReq('无效的版本游标')
    const pageSize = 48
    const result = await this.pool.query<{ id: string }>(
      `SELECT t.id::text AS id, t.owner_kind AS "ownerKind", t.owner_id::text AS "ownerId",
              t.version, t.provider, t.model, t.op, t.status, t.blob_sha AS "blobSha",
              t.created_at AS "createdAt", t.finished_at AS "finishedAt", t.cost_credits::text AS "costCredits",
              t.error_code AS "errorCode", t.qa,
              CASE WHEN jsonb_typeof(t.meta->'durationMs') = 'number'
                   THEN (t.meta->>'durationMs')::float8 END AS "durationMs",
              CASE WHEN t.owner_kind = 'final' THEN jsonb_build_object(
                'variant', t.meta->'variant', 'variantKey', t.meta->'variantKey',
                'masterAssetId', t.meta->'masterAssetId', 'previewAssetId', t.meta->'previewAssetId', 'previewSha', t.meta->'previewSha',
                'srtSha', t.meta->'srtSha', 'credits', t.meta->'credits', 'revisionId', t.meta->'revisionId',
                'detached', t.meta->'detached', 'qa', t.meta->'qa') END AS final
         FROM studio_workflow_nodes n
         JOIN studio_projects p ON p.id = n.project_id
         JOIN studio_takes t ON t.project_id = p.id
        WHERE p.user_id = $1 AND p.id = $2 AND p.deleted_at IS NULL AND n.id = $3
          AND (t.owner_id = n.id OR
            (n.kind='gen_tts' AND t.owner_kind='line' AND t.owner_id::text = n.config->>'lineId') OR
            (t.owner_id::text = n.config->>'shotId' AND
              ((n.kind = 'gen_image' AND t.owner_kind = 'shot_frame') OR
               (n.kind = 'gen_video' AND t.owner_kind = 'shot_video'))))
          AND t.status = 'succeeded' AND t.blob_sha IS NOT NULL
          AND ($4::uuid IS NULL OR (t.id IS DISTINCT FROM n.active_take_id AND (t.version,t.id) < (
            SELECT a.version,a.id FROM studio_takes a WHERE a.id = $4 AND a.project_id = p.id)))
        -- Always include the adopted take on page one even if it is hundreds of versions old.
        ORDER BY (t.id = n.active_take_id) DESC NULLS LAST, t.version DESC, t.id DESC LIMIT $5`,
      [userId, projectId, nodeId, before || null, pageSize + 1],
    )
    const takes = result.rows.slice(0, pageSize)
    return { takes, next: result.rows.length > pageSize ? takes.at(-1)!.id : null }
  }

  async selectNodeTake(
    userId: string,
    projectId: string,
    nodeId: string,
    takeId: string,
  ): Promise<{ node: WorkflowNode; staleNodeIds: string[] }> {
    if (!UUID_RE.test(nodeId) || !UUID_RE.test(takeId)) throw badReq('无效的节点或版本 ID')
    return inTx(this.pool, async (c) => {
      await c.query('SELECT id FROM studio_projects WHERE id = $1 AND user_id = $2 FOR UPDATE', [projectId, userId])
      const project = await this.ensureOwned(c, userId, projectId)
      await this.materializeLegacyIfNeeded(c, projectId, project)
      const nodeRes = await c.query<NodeDbRow>(
        'SELECT * FROM studio_workflow_nodes WHERE id = $1 AND project_id = $2 FOR UPDATE',
        [nodeId, projectId],
      )
      const existingNode = nodeRes.rows[0]
      if (!existingNode) throw notFound()
      const takeRes = await c.query<{
        id: string
        status: string
        owner_id: string
        owner_kind: string
        blob_sha: string | null
        mime: string | null
        provider: string
        model: string
        meta: Record<string, unknown> | null
      }>(
        `SELECT t.id::text AS id, t.status, t.owner_id::text AS owner_id, t.owner_kind, t.blob_sha, b.mime,
                t.provider, t.model, t.meta
           FROM studio_takes t LEFT JOIN studio_blobs b ON b.sha256 = t.blob_sha
          WHERE t.id = $1 AND t.project_id = $2`,
        [takeId, projectId],
      )
      const take = takeRes.rows[0]
      if (!take || take.status !== 'succeeded') {
        throw badReq('目标候选版本不存在或尚未成功生成')
      }
      const legacyShotId =
        existingNode.config && typeof existingNode.config.shotId === 'string'
          ? existingNode.config.shotId
          : null
      const legacyMatch = legacyShotId && take.owner_id === legacyShotId && (
        (existingNode.kind === 'gen_image' && take.owner_kind === 'shot_frame') ||
        (existingNode.kind === 'gen_video' && take.owner_kind === 'shot_video')
      )
      const legacyLine = existingNode.kind === 'gen_tts' && take.owner_kind === 'line' &&
        take.owner_id === existingNode.config.lineId
      if (take.owner_id !== nodeId && !legacyMatch && !legacyLine) {
        throw badReq('目标候选版本不属于当前节点')
      }
      if (existingNode.status === 'queued' || existingNode.status === 'running') {
        throw new HttpError(409, 'STUDIO_WORKFLOW_ACTIVE', '该镜头正在生成，完成后可切换版本。')
      }
      if (existingNode.active_take_id === take.id && existingNode.status === 'succeeded' && !existingNode.stale) {
        return { node: mapNode(existingNode), staleNodeIds: [] }
      }
      const durationMs =
        typeof take.meta?.durationMs === 'number' && Number.isFinite(take.meta.durationMs)
          ? take.meta.durationMs
          : undefined
      const nextOutputData: Record<string, unknown> = {
        ...(existingNode.output_data && typeof existingNode.output_data === 'object'
          ? existingNode.output_data
          : {}),
        takeId: take.id,
        ...(take.blob_sha ? { blobSha: take.blob_sha } : {}),
        ...(take.mime ? { mime: take.mime } : {}),
        ...(durationMs !== undefined ? { durationMs } : {}),
        provider: take.provider,
        model: take.model,
      }
      // A manually selected historical take is not the output of the latest run.
      if (existingNode.active_take_id !== take.id) {
        nextOutputData.deliveryReceipt = undefined
        // Never display a later cut's review or time map on an older version.
        for (const key of ['masterAssetId', 'previewAssetId', 'previewSha', 'clipMap', 'finalAvReview', 'editorReport', 'qa', 'srtSha', 'revisionId', 'resolution', 'subtitles', 'inputsKey', 'hasAudio', 'cues']) {
          delete nextOutputData[key]
          if (take.meta?.[key] !== undefined) nextOutputData[key] = take.meta[key]
        }
      }
      const updated = await c.query<NodeDbRow>(
        `UPDATE studio_workflow_nodes
         SET active_take_id = $3, output_data = $4::jsonb, status = 'succeeded', stale = FALSE, last_error = NULL, progress = 100, updated_at = NOW()
         WHERE id = $1 AND project_id = $2
         RETURNING *`,
        [nodeId, projectId, takeId, JSON.stringify(nextOutputData)],
      )
      if (!updated.rows[0]) throw notFound()
      const edgesRes = await c.query<EdgeDbRow>(
        'SELECT * FROM studio_workflow_edges WHERE project_id = $1',
        [projectId],
      )
      const staleNodeIds = collectDownstream([nodeId], edgesRes.rows.map(mapEdge))
      if (staleNodeIds.length > 0) {
        await c.query(
          `UPDATE studio_workflow_nodes SET stale = TRUE, updated_at = NOW()
           WHERE project_id = $1 AND id = ANY($2::uuid[]) AND status = 'succeeded'`,
          [projectId, staleNodeIds],
        )
      }
      await appendStudioEvent(c, projectId, 'workflow.node_status', {
        nodeId,
        status: 'succeeded',
        activeTakeId: takeId,
        staleNodeIds,
        message: '已采纳候选版本并同步标记下游待更新',
      })
      await appendStudioEvent(c, projectId, 'workflow.node_take_selected', {
        nodeId,
        takeId,
      })
      return { node: mapNode(updated.rows[0]), staleNodeIds }
    })
  }

  async listTemplates(userId: string): Promise<{ builtins: WorkflowTemplate[]; mine: WorkflowTemplate[] }> {
    const r = await this.pool.query<{
      id: string
      name: string
      description: string
      category: string
      graph: WorkflowTemplate['graph']
      created_at: Date | string
    }>(
      `SELECT id::text AS id, name, description, category, graph, created_at
       FROM studio_workflow_templates WHERE user_id = $1 ORDER BY updated_at DESC LIMIT $2`,
      [userId, WORKFLOW_BOUNDS.templates],
    )
    const features = studioFilmFeatures(userId)
    return {
      builtins: builtinTemplatesFor(userId, this.templateCreative).filter(t =>
        t.graph.nodes.every(n => {
          const feature = nodeFeature(n.kind)
          return !feature || features[feature]
        }),
      ),
      mine: r.rows.map((row) => ({
        id: row.id,
        name: row.name,
        description: row.description,
        category: row.category,
        builtin: false,
        graph: row.graph,
        createdAt: toIso(row.created_at),
      })),
    }
  }

  async saveTemplate(
    userId: string,
    input: { name: string; description?: string; category?: string; projectId?: string; graph?: WorkflowTemplate['graph'] },
  ): Promise<WorkflowTemplate> {
    const name = typeof input.name === 'string' ? input.name.trim().slice(0, 120) : ''
    if (!name) throw badReq('请填写模板名称')
    let graph = input.graph
    if (!graph && input.projectId && UUID_RE.test(input.projectId)) {
      const current = await this.getGraph(userId, input.projectId)
      const refById = new Map(current.nodes.map((n, idx) => [n.id, `n${idx + 1}`]))
      graph = {
        nodes: current.nodes.map((n) => ({
          refId: refById.get(n.id)!,
          kind: n.kind,
          label: n.label,
          position: n.position,
          config: n.config,
          groupId: n.groupId,
        })),
        edges: current.edges
          .filter((e) => refById.has(e.sourceNodeId) && refById.has(e.targetNodeId))
          .map((e) => ({
            sourceRef: refById.get(e.sourceNodeId)!,
            sourcePort: e.sourcePort,
            targetRef: refById.get(e.targetNodeId)!,
            targetPort: e.targetPort,
          })),
      }
    }
    if (!graph || !Array.isArray(graph.nodes) || graph.nodes.length === 0) {
      throw badReq('模板至少需要包含一个工作流节点')
    }
    const countRes = await this.pool.query<{ n: number }>(
      'SELECT COUNT(*)::int AS n FROM studio_workflow_templates WHERE user_id = $1',
      [userId],
    )
    if ((countRes.rows[0]?.n ?? 0) >= WORKFLOW_BOUNDS.templates) {
      throw new HttpError(409, 'STUDIO_TEMPLATE_LIMIT', `最多保存 ${WORKFLOW_BOUNDS.templates} 个自定义模板`)
    }
    const id = randomUUID()
    const desc = typeof input.description === 'string' ? input.description.trim().slice(0, 500) : ''
    const cat = typeof input.category === 'string' && input.category.trim() ? input.category.trim().slice(0, 40) : 'custom'
    const inserted = await this.pool.query<{ created_at: Date | string }>(
      `INSERT INTO studio_workflow_templates(id, user_id, name, description, category, graph)
       VALUES ($1, $2, $3, $4, $5, $6::jsonb) RETURNING created_at`,
      [id, userId, name, desc, cat, JSON.stringify(graph)],
    )
    return {
      id,
      name,
      description: desc,
      category: cat,
      builtin: false,
      graph,
      createdAt: toIso(inserted.rows[0]!.created_at),
    }
  }

  async deleteTemplate(userId: string, templateId: string): Promise<void> {
    if (!UUID_RE.test(templateId)) throw notFound()
    const r = await this.pool.query(
      'DELETE FROM studio_workflow_templates WHERE id = $1 AND user_id = $2',
      [templateId, userId],
    )
    if (!r.rowCount) throw notFound()
  }

  async applyTemplate(
    userId: string,
    projectId: string,
    templateId: string,
    replace = true,
  ): Promise<{ nodes: WorkflowNode[]; edges: WorkflowEdge[] }> {
    const { patch } = await this.prepareTemplate(userId, projectId, templateId, replace)
    const out = await this.patchGraph(userId, projectId, patch)
    return { nodes: out.nodes, edges: out.edges }
  }

  /** Let the director check for an already applied template before writing.
   * A concurrent edit invalidates this plan under the normal patch lock. */
  async prepareTemplate(userId: string, projectId: string, templateId: string, replace: boolean) {
    const builtin = builtinTemplatesFor(userId, this.templateCreative).find((t) => t.id === templateId)
    let tpl: WorkflowTemplate | undefined = builtin
    if (!tpl && UUID_RE.test(templateId)) {
      const r = await this.pool.query<{
        id: string
        name: string
        description: string
        category: string
        graph: WorkflowTemplate['graph']
      }>(
        'SELECT id::text AS id, name, description, category, graph FROM studio_workflow_templates WHERE id = $1 AND user_id = $2',
        [templateId, userId],
      )
      if (r.rows[0]) tpl = { ...r.rows[0], builtin: false }
    }
    if (!tpl) throw notFound()

    const current = await this.getGraph(userId, projectId)
    const offsetY = replace || current.nodes.length === 0 ? 0 : Math.max(...current.nodes.map((n) => n.position.y), 0) + 280
    const idByRef = new Map<string, string>()
    const upsertNodes: WorkflowNodeUpsert[] = tpl.graph.nodes.map((n) => {
      const id = randomUUID()
      idByRef.set(n.refId, id)
      return {
        id,
        kind: n.kind,
        label: n.label,
        position: { x: n.position.x, y: n.position.y + offsetY },
        config: n.config,
        groupId: n.groupId ?? null,
      }
    })
    const upsertEdges: WorkflowEdgeUpsert[] = tpl.graph.edges
      .filter((e) => idByRef.has(e.sourceRef) && idByRef.has(e.targetRef))
      .map((e) => ({
        sourceNodeId: idByRef.get(e.sourceRef)!,
        sourcePort: e.sourcePort,
        targetNodeId: idByRef.get(e.targetRef)!,
        targetPort: e.targetPort,
      }))

    const expectedNodeIds = current.nodes.map(n => n.id)
    return {
      current,
      patch: {
        expectedNodeIds,
        deleteNodeIds: replace ? expectedNodeIds : [],
        upsertNodes,
        upsertEdges,
        autoStale: false,
      },
    }
  }

  async listDirectorTurns(userId: string, projectId: string): Promise<DirectorTurnRecord[]> {
    await this.ensureOwned(this.pool, userId, projectId)
    const r = await this.pool.query<TurnDbRow>(
      'SELECT * FROM studio_director_turns WHERE project_id = $1 ORDER BY created_at DESC, id DESC LIMIT 80',
      [projectId],
    )
    return r.rows.map(mapTurn).reverse()
  }

  async createDirectorTurn(input: {
    projectId: string
    userId: string
    role: 'user' | 'assistant'
    text: string
    references?: DirectorReference[]
    steps?: DirectorStep[]
    status?: 'streaming' | 'done' | 'failed' | 'canceled'
    model?: string
  }): Promise<DirectorTurnRecord> {
    const id = randomUUID()
    const r = await this.pool.query<TurnDbRow>(
      `INSERT INTO studio_director_turns(id, project_id, user_id, role, text, references_json, steps_json, status, model)
       VALUES ($1,$2,$3,$4,$5,$6::jsonb,$7::jsonb,$8,$9) RETURNING *`,
      [
        id,
        input.projectId,
        input.userId,
        input.role,
        input.text.slice(0, 24000),
        JSON.stringify(input.references ?? []),
        JSON.stringify(input.steps ?? []),
        input.status ?? 'done',
        (input.model ?? '').slice(0, 80),
      ],
    )
    return mapTurn(r.rows[0]!)
  }

  async updateDirectorTurn(
    turnId: string,
    patch: {
      text?: string
      steps?: DirectorStep[]
      status?: 'streaming' | 'done' | 'failed' | 'canceled'
      costCredits?: bigint
      model?: string
    },
  ): Promise<void> {
    await this.pool.query(
      `UPDATE studio_director_turns
       SET text = COALESCE($2, text),
           steps_json = COALESCE($3::jsonb, steps_json),
           status = COALESCE($4, status),
           cost_credits = COALESCE($5, cost_credits),
           model = COALESCE($6, model),
           updated_at = NOW()
       WHERE id = $1`,
      [
        turnId,
        patch.text !== undefined ? patch.text.slice(0, 24000) : null,
        patch.steps !== undefined ? JSON.stringify(patch.steps) : null,
        patch.status ?? null,
        patch.costCredits !== undefined ? patch.costCredits.toString() : null,
        patch.model !== undefined ? patch.model.slice(0, 80) : null,
      ],
    )
  }

  async recoverStaleDirectorTurns(staleMinutes = 0): Promise<number> {
    const mins = Math.max(0, Math.trunc(staleMinutes))
    const r = await this.pool.query(
      mins > 0
        ? `UPDATE studio_director_turns SET status = 'failed', updated_at = NOW()
            WHERE status = 'streaming' AND updated_at < NOW() - make_interval(mins => $1)`
        : `UPDATE studio_director_turns SET status = 'failed', updated_at = NOW()
            WHERE status = 'streaming'`,
      mins > 0 ? [mins] : [],
    )
    return r.rowCount ?? 0
  }
}
