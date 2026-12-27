import { soundNodeJob, usesSound, validateAudioNode } from './audioNodes.js'
import { musicCommit } from '../../flow/music.js'
// OCV5-1378 Media Studio DAG workflow execution engine: wave-based scheduler,
// node executors across image/video/tts/music/sfx/upscale/stt/qa/compare/compose,
// and failure cascade cancellation.

import { randomUUID } from 'node:crypto'
import { createReadStream } from 'node:fs'
import { copyFile, readFile, stat, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import type { Pool, PoolClient } from 'pg'

import { MAX_REFERENCE_IMAGES } from '../../billing/image2Run.js'
import { HttpError } from '../../http/util.js'
import { type SubtitleCue, toAss, toSrt } from '../compose/ass.js'
import { phrases } from '../compose/finish.js'
import type { ComposeSpec } from '../compose/spec.js'
import { audioDurationMs } from '../music/audioLength.js'
import { bookTaskCharge, reserveBudget } from '../orchestrator/budget.js'
import {
  type ExportResolution,
  type ExportSubtitles,
  canvasFor,
  finalQa,
  variantKey,
} from '../orchestrator/composeJob.js'
import {
  type CreativeJob,
  type Cue,
  voices as GEMINI_VOICES,
  isSoundJob,
  providerFor,
} from '../orchestrator/creativeContract.js'
import { type CreativeRunner, audioOutput, localSound } from '../orchestrator/creativeRunner.js'
import {
  creativeJobCreditPrice,
  ensureCreativeSpendableBalance,
  settleCreativeChargeInTx,
} from '../orchestrator/creativeStudio.js'
import { reserveDirectorStep } from '../orchestrator/directorBudget.js'
import { directorModelOf } from '../orchestrator/directorModel.js'
import { type ExecuteDeps, projectOf } from '../orchestrator/executeHelpers.js'
import { reserveAudio } from '../orchestrator/googleAudio.js'
import { LeaseLostError, withLease } from '../orchestrator/lease.js'
import { selectProjectMedia } from '../orchestrator/mediaSelection.js'
import { providerIssue } from '../orchestrator/providerFailure.js'
import { CLIP_POINTS, contactSheet } from '../orchestrator/qa.js'
import { speechParts } from '../orchestrator/speech.js'
import { gptImageAdapter } from '../providers/adapters/gptImage.js'
import { workflowQaCharge, workflowQaChargeFor } from '../providers/charges.js'
import { studioFlowChannel } from '../providers/flowCapabilities.js'
import { type ProviderRegistry, STUDIO_MUSIC_SOURCES, studioMusicSource } from '../providers/registry.js'
import {
  type MediaInput,
  type MediaOp,
  type MediaProvider,
  MediaProviderError,
  type MediaRequest,
  type MediaResult,
  type StudioUser,
  defaultModelFor,
  kindOf,
  supportsOp,
} from '../providers/types.js'
import { type StudioTask, enqueueStudioTask, finishStudioTask } from '../queue.js'
import { appendStudioEvent } from '../store.js'
import type { StudioWorkflowStore } from './store.js'
import { clipDuration, pickVisual, validateVisual } from './visualRequest.js'
import {
  DEFAULT_TIMELINE,
  type WorkflowEdge,
  type WorkflowNode,
  type WorkflowNodeKind,
  type WorkflowNodeStatus,
  type WorkflowTimeline,
  collectDownstream,
  orderCompositionEdges,
  validateWorkflowDag,
} from './types.js'

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i
const IMMEDIATE_KINDS: ReadonlySet<WorkflowNodeKind> = new Set([
  'source_prompt',
  'source_asset',
  'source_music',
  'compare_select',
])
const AUDIO_EXT: Record<string, string> = {
  'audio/mpeg': 'mp3',
  'audio/wav': 'wav',
  'audio/ogg': 'ogg',
  'audio/flac': 'flac',
}
const IMAGE_EXT: Record<string, string> = {
  'image/png': 'png',
  'image/jpeg': 'jpg',
  'image/webp': 'webp',
}
const OPENAI_VOICES = ['alloy', 'coral', 'nova', 'onyx', 'sage', 'marin', 'cedar'] as const
const EDGE_VOICES = ['zh-CN-XiaoxiaoNeural', 'zh-CN-YunxiNeural', 'en-US-JennyNeural'] as const
const AMBIENT_SOUNDS = ['rain', 'wind', 'sea', 'chime', 'impact'] as const
const VISION_MEDIA_TYPES = new Set(['image/png', 'image/jpeg', 'image/gif', 'image/webp'])
const FLOW_UPSCALE_FALLBACK_CODES = new Set([
  'FLOW_UPSCALE_EXPIRED',
  'FLOW_UPSCALE_BUSY',
  'FLOW_UPSCALE_UNAVAILABLE',
  'FLOW_UPSCALE_PAID_NOT_SUPPORTED',
  'MISSING_VIDEO',
  'CREATIVE_PROVIDER_FAILED',
])

function flowUpscaleFallbackCode(err: unknown): string | null {
  if (!err || typeof err !== 'object') return null
  if (err instanceof LeaseLostError) return null
  if (err instanceof Error && err.name === 'AbortError') return null
  const code =
    typeof (err as { code?: unknown }).code === 'string'
      ? (err as { code: string }).code
      : err instanceof Error
        ? err.message
        : null
  return code && FLOW_UPSCALE_FALLBACK_CODES.has(code) ? code : null
}

export type WorkflowRunMode = 'single' | 'downstream' | 'dirty'

export interface WorkflowNodeTaskPayload {
  nodeId: string
  runId: string
  cascadeIds?: string[]
  takeId?: string
  providerId?: string
  booked?: string
  audioReserved?: boolean
  qaReserved?: boolean
  sharedAudio?: boolean
}

export interface EnqueueWorkflowRunInput {
  pool: Pool
  store: StudioWorkflowStore
  providers?: ProviderRegistry
  creative?: CreativeRunner
  userId: string
  projectId: string
  mode: WorkflowRunMode
  /** A card only confirms work in the displayed group. */
  restrictToNodeIds?: boolean
  nodeId?: string
  nodeIds?: string[]
  kick?: (projectId: string) => void
}

export interface EnqueueWorkflowRunResult {
  deliveryReceiptVersion: 1
  runId: string
  orderedNodeIds: string[]
  immediateNodeIds: string[]
  queuedNodeIds: string[]
  waitingNodeIds: string[]
  taskIds: string[]
}

export interface UpstreamMediaItem {
  nodeId: string
  nodeKind: WorkflowNodeKind
  label: string
  port: string
  takeId: string | null
  blobSha: string
  mime: string | null
  durationMs: number | null
  hasAudio?: boolean
  flowJob?: string
  resumeSnapshotId?: string
  text?: string
}

export interface CollectedInputs {
  texts: string[]
  text: string
  images: UpstreamMediaItem[]
  firstFrame: UpstreamMediaItem | null
  lastFrame: UpstreamMediaItem | null
  refImages: UpstreamMediaItem[]
  videos: UpstreamMediaItem[]
  audios: UpstreamMediaItem[]
  cues: SubtitleCue[]
  cueGroups?: Array<{ nodeId: string; cues: SubtitleCue[] }>
  byPort: Map<string, Array<{ node: WorkflowNode; media: UpstreamMediaItem | null; text: string }>>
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
}

interface TakeMetaRow {
  id: string
  blob_sha: string | null
  provider: string
  model: string
  op: string
  meta: Record<string, unknown> | null
  provider_ref: Record<string, unknown> | null
  mime: string | null
}

interface NodeExecutionOutcome {
  afterCommit?: () => Promise<void>
  activeTakeId: string | null
  outputData: Record<string, unknown>
  takeId?: string
  blobSha?: string | null
  costCredits: bigint
  providerRef?: { table: string; id: string } | null
  model?: string
  takeMeta?: Record<string, unknown>
  overReservation?: boolean
  progressLabel?: string
  creativeCharge?: {
    uid: string
    price: bigint
    jobKind: CreativeJob['kind']
    provider: string
  }
}

async function inTx<T>(pool: Pool, fn: (c: PoolClient) => Promise<T>): Promise<T> {
  const c = await pool.connect()
  try {
    await c.query('BEGIN')
    const out = await fn(c)
    await c.query('COMMIT')
    return out
  } catch (err) {
    await c.query('ROLLBACK').catch(() => {
      /* ignore rollback error */
    })
    throw err
  } finally {
    c.release()
  }
}

function str(v: unknown): string {
  return typeof v === 'string' ? v.trim() : ''
}

function round2(n: number): number {
  return Math.round(n * 100) / 100
}

function toAspect(raw: unknown, fallback: '16:9' | '9:16' | '1:1'): '16:9' | '9:16' | '1:1' {
  return raw === '16:9' || raw === '9:16' || raw === '1:1' ? raw : fallback
}

function mapNodeRow(r: NodeDbRow): WorkflowNode {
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
    createdAt: r.created_at instanceof Date ? r.created_at.toISOString() : String(r.created_at),
    updatedAt: r.updated_at instanceof Date ? r.updated_at.toISOString() : String(r.updated_at),
  }
}

function mapEdgeRow(r: EdgeDbRow): WorkflowEdge {
  return {
    id: r.id,
    projectId: r.project_id,
    sourceNodeId: r.source_node_id,
    sourcePort: r.source_port,
    targetNodeId: r.target_node_id,
    targetPort: r.target_port,
  }
}

function selectWorkflowProvider(
  providers: ProviderRegistry | undefined,
  user: StudioUser,
  op: MediaOp,
  settings: Record<string, unknown>,
  config: Record<string, unknown>,
): { provider: MediaProvider; model?: string } | null {
  if (!providers) return null
  if (kindOf(op) === 'image' || kindOf(op) === 'video') return pickVisual(providers, user, op, settings, config)
  const explicitProvider = str(config.provider)
  const explicitModel = str(config.model)
  if (explicitProvider) {
    const p = providers.get(explicitProvider)
    if (p && supportsOp(p, op)) {
      const st = p.status(user).state
      if (st === 'ready' || st === 'offline') {
        const model =
          explicitModel && supportsOp(p, op, explicitModel)
            ? explicitModel
            : defaultModelFor(p, op)?.id
        return { provider: p, model }
      }
    }
  }
  const picked = selectProjectMedia(
    providers,
    user,
    op,
    settings,
    explicitModel ? { model: explicitModel } : undefined,
  )
  if (picked) {
    const st = picked.provider.status(user).state
    if (st === 'ready' || st === 'offline') return picked
  }
  const fallback = providers.candidates(kindOf(op), op, user, { includeOffline: true })[0]
  if (!fallback) return null
  const st = fallback.status(user).state
  if (st !== 'ready' && st !== 'offline') return null
  const model =
    explicitModel && supportsOp(fallback, op, explicitModel)
      ? explicitModel
      : defaultModelFor(fallback, op)?.id
  return { provider: fallback, model }
}

function resolveNodeAffinity(
  providers: ProviderRegistry | undefined,
  userId: string,
  node: WorkflowNode,
  settings: Record<string, unknown>,
): 'muse' | undefined {
  if (!providers) return undefined
  let op: MediaOp | null = null
  if (node.kind === 'gen_image') op = node.config.mode === 'i2i' || node.config.mode === 'edit' ? 'image.edit' : 'image.generate'
  else if (node.kind === 'gen_video')
    op =
      node.config.mode === 'extend'
        ? 'video.extend'
        : node.config.mode === 't2v'
          ? 'video.from_text'
          : 'video.from_image'
  if (!op) return undefined
  const picked = selectWorkflowProvider(providers, { id: userId }, op, settings, node.config)
  return picked?.provider.affinity() === 'muse' ? 'muse' : undefined
}

function validateNodeBeforeEnqueue(
  node: WorkflowNode,
  edges: readonly WorkflowEdge[],
  providers: ProviderRegistry | undefined,
  creative: CreativeRunner | undefined,
  userId: string,
  settings: Record<string, unknown>,
): void {
  const hasTextEdge = edges.some(
    (e) => e.targetNodeId === node.id && (e.targetPort === 'text' || e.sourcePort === 'text'),
  )
  if (node.kind === 'gen_image') {
    validateVisual(node, edges, providers, { id: userId }, settings)
    if (!str(node.config.prompt) && !hasTextEdge) {
      throw new HttpError(400, 'INVALID_INPUT', '请填写生图提示词或连接上游提示词节点')
    }
    return
  }
  if (node.kind === 'gen_video') {
    validateVisual(node, edges, providers, { id: userId }, settings)
    return
  }
  if (['gen_tts', 'gen_music', 'gen_sfx'].includes(node.kind)) {
    return validateAudioNode(node, hasTextEdge, creative, userId)
  }
  if (node.kind === 'proc_stt' && creative) {
    const cap = creative.allowed(userId) ? creative.capabilities(userId) : null
    if (!cap?.engine || cap.audioOnly) {
      throw new HttpError(409, 'STUDIO_PROVIDER_UNCONFIGURED', '字幕识别服务（STT）未配置')
    }
  }
}

async function resolveImmediatePayload(
  db: Pool | PoolClient,
  projectId: string,
  userId: string,
  node: WorkflowNode,
  edges: readonly WorkflowEdge[],
  stateById: ReadonlyMap<string, WorkflowNode>,
): Promise<{ activeTakeId: string | null; outputData: Record<string, unknown> }> {
  if (node.kind === 'source_prompt') {
    const text = str(node.config.text)
    const role = str(node.config.role) || 'prompt'
    return { activeTakeId: null, outputData: { text, role } }
  }
  if (node.kind === 'source_asset') {
    const assetId = str(node.config.assetId)
    let blobSha = str(node.config.blobSha)
    let name = str(node.config.name) || node.label
    let mediaKind = str(node.config.mediaKind) || 'image'
    let mime: string | null = null
    if (!blobSha && UUID_RE.test(assetId)) {
      const r = await db.query<{
        blob_sha: string | null
        name: string
        kind: string
        mime: string | null
      }>(
        `SELECT a.blob_sha, a.name, a.kind, b.mime
         FROM studio_assets a LEFT JOIN studio_blobs b ON b.sha256 = a.blob_sha
         WHERE a.id = $1 AND a.project_id = $2`,
        [assetId, projectId],
      )
      const row = r.rows[0]
      if (row) {
        blobSha = row.blob_sha ?? ''
        if (!name) name = row.name
        mime = row.mime
        if (mime?.startsWith('audio/')) mediaKind = 'audio'
        else if (mime?.startsWith('video/')) mediaKind = 'video'
      }
    } else if (!blobSha && node.activeTakeId && UUID_RE.test(node.activeTakeId)) {
      const r = await db.query<{ blob_sha: string | null; mime: string | null }>(
        `SELECT t.blob_sha, b.mime
         FROM studio_takes t LEFT JOIN studio_blobs b ON b.sha256 = t.blob_sha
         WHERE t.id = $1 AND t.project_id = $2`,
        [node.activeTakeId, projectId],
      )
      blobSha = r.rows[0]?.blob_sha ?? ''
      mime = r.rows[0]?.mime ?? null
    }
    return {
      activeTakeId: node.activeTakeId,
      outputData: {
        assetId: assetId || null,
        blobSha: blobSha || null,
        mediaKind,
        name,
        ...(mime ? { mime } : {}),
      },
    }
  }
  if (node.kind === 'source_music') {
    const providerId = str(node.config.providerId) || STUDIO_MUSIC_SOURCES.catalog.id
    const trackId = str(node.config.trackId)
    let title = str(node.config.title) || node.label
    let blobSha = str(node.config.blobSha)
    let mime: string | null = null
    let durationMs: number | null = null
    if (!blobSha && UUID_RE.test(trackId)) {
      if (studioMusicSource(providerId)?.scope === 'owner') {
        const r = await db.query<{
          blob_sha: string
          title: string
          mime: string
          duration_ms: number | null
        }>(
          'SELECT blob_sha, title, mime, duration_ms FROM studio_user_tracks WHERE id = $1 AND user_id = $2 AND deleted_at IS NULL',
          [trackId, userId],
        )
        const row = r.rows[0]
        if (row) {
          blobSha = row.blob_sha
          title = row.title
          mime = row.mime
          durationMs = row.duration_ms
        }
      } else {
        const r = await db.query<{
          blob_sha: string
          title: string
          mime: string
          duration_ms: number | null
        }>(
          'SELECT blob_sha, title, mime, duration_ms FROM studio_music_catalog WHERE id = $1 AND active',
          [trackId],
        )
        const row = r.rows[0]
        if (row) {
          blobSha = row.blob_sha
          title = row.title
          mime = row.mime
          durationMs = row.duration_ms
        }
      }
    }
    return {
      activeTakeId: node.activeTakeId,
      outputData: {
        mediaKind: 'audio',
        providerId,
        trackId: trackId || null,
        title,
        blobSha: blobSha || null,
        ...(mime ? { mime } : {}),
        ...(durationMs !== null ? { durationMs } : {}),
      },
    }
  }
  // compare_select: pass through the selected upstream slot with zero cost
  const selectedSlot = str(node.config.selectedSlot) || 'in_a'
  const incoming = edges.filter((e) => e.targetNodeId === node.id)
  const chosenEdge = incoming.find((e) => e.targetPort === selectedSlot) ?? incoming[0]
  const src = chosenEdge ? stateById.get(chosenEdge.sourceNodeId) : undefined
  return {
    activeTakeId: src?.activeTakeId ?? null,
    outputData: {
      ...(src?.outputData ?? {}),
      selectedSlot: chosenEdge?.targetPort ?? selectedSlot,
      sourceNodeId: src?.id ?? null,
      activeTakeId: src?.activeTakeId ?? null,
    },
  }
}

// Bind the selected output to its producer in the SAME node update. A re-run
// retains the previous output while pending or on failure, and project events
// are a bounded feed, not durable proof. Never inherit an input node's receipt.
function serializeWorkflowResult(
  outputData: Record<string, unknown>,
  takeId: string | null,
  runId: string,
  taskId?: string,
): string {
  return JSON.stringify({
    ...outputData,
    deliveryReceipt: { runId, taskId, takeId, blobSha: outputData.blobSha ?? null },
  })
}

async function persistImmediateNode(
  c: PoolClient,
  projectId: string,
  nodeId: string,
  activeTakeId: string | null,
  outputData: Record<string, unknown>,
  runId: string,
): Promise<void> {
  await c.query(
    `UPDATE studio_workflow_nodes
     SET status = 'succeeded', stale = FALSE, progress = 100, progress_label = '已就绪',
         active_take_id = $3, output_data = $4::jsonb, last_error = NULL, updated_at = NOW()
     WHERE id = $1 AND project_id = $2`,
    [nodeId, projectId, activeTakeId, serializeWorkflowResult(outputData, activeTakeId, runId)],
  )
  await appendStudioEvent(c, projectId, 'workflow.node_status', {
    nodeId,
    status: 'succeeded',
    progress: 100,
    progressLabel: '已就绪',
    activeTakeId,
    runId,
  })
}

async function markQueuedNode(
  c: PoolClient,
  projectId: string,
  nodeId: string,
  progressLabel: string,
  runId: string,
): Promise<void> {
  await c.query(
    `UPDATE studio_workflow_nodes
     SET status = 'queued', stale = FALSE, progress = 0, progress_label = $3,
         last_error = NULL, updated_at = NOW()
     WHERE id = $1 AND project_id = $2`,
    [nodeId, projectId, progressLabel],
  )
  await appendStudioEvent(c, projectId, 'workflow.node_status', {
    nodeId,
    status: 'queued',
    progress: 0,
    progressLabel,
    runId,
  })
}

function planRun(
  graph: Awaited<ReturnType<StudioWorkflowStore['loadRunGraphTx']>>,
  input: EnqueueWorkflowRunInput,
) {
  const { mode } = input
  const dag = validateWorkflowDag(graph.nodes, graph.edges)
  if (!dag.ok) throw new HttpError(400, 'STUDIO_WORKFLOW_INVALID', dag.error)

  const nodeById = new Map(graph.nodes.map((n) => [n.id, n]))
  const rawSeeds = [...(input.nodeId ? [input.nodeId] : []), ...(input.nodeIds ?? [])].filter(
    (id): id is string => typeof id === 'string' && id.length > 0,
  )
  const seeds = [...new Set(rawSeeds)]
  for (const s of seeds) {
    if (!nodeById.has(s)) {
      throw new HttpError(404, 'NOT_FOUND', `工作流节点不存在：${s}`)
    }
  }

  const targetSet = new Set<string>()
  if (mode === 'single') {
    if (seeds.length === 0) {
      throw new HttpError(400, 'STUDIO_WORKFLOW_INVALID', '单节点运行必须指定 nodeId 或 nodeIds')
    }
    for (const s of seeds) targetSet.add(s)
  } else if (mode === 'downstream') {
    if (seeds.length === 0) {
      for (const n of graph.nodes) targetSet.add(n.id)
    } else {
      for (const s of seeds) targetSet.add(s)
      for (const d of collectDownstream(seeds, graph.edges)) targetSet.add(d)
    }
  } else {
    // dirty mode: all non-succeeded or stale nodes, plus their downstream cascade
    const scope =
      seeds.length > 0 ? new Set([...seeds, ...collectDownstream(seeds, graph.edges)]) : null
    const dirtySeeds = graph.nodes
      .filter((n) => (!scope || scope.has(n.id)) && (n.status !== 'succeeded' || n.stale))
      .map((n) => n.id)
    for (const d of dirtySeeds) targetSet.add(d)
    for (const ds of collectDownstream(dirtySeeds, graph.edges)) targetSet.add(ds)
  }

  return { nodeById, orderedNodeIds: dag.order.filter((id) => targetSet.has(id)) }
}

/**
 * Enqueue a workflow DAG run (`single` | `downstream` | `dirty`).
 * Zero-cost source / branch nodes with ready inputs resolve synchronously in topological order;
 * async nodes are scheduled in true DAG waves so downstream tasks wait until all upstream
 * dependencies in the batch succeed.
 */
export async function enqueueWorkflowRun(
  input: EnqueueWorkflowRunInput,
): Promise<EnqueueWorkflowRunResult> {
  const { pool, store, providers, userId, projectId, mode } = input
  await input.creative?.prepareSound?.(userId)
  const runId = randomUUID()
  let orderedNodeIds: string[] = []
  const immediateNodeIds: string[] = []
  const queuedNodeIds: string[] = []
  const waitingNodeIds: string[] = []
  const taskIds: string[] = []

  await inTx(pool, async (c) => {
    const projRes = await c.query<{
      id: string; status: string; settings: Record<string, unknown>; brief: string; aspect: string
    }>(
      'SELECT id::text AS id, status, settings, brief, aspect FROM studio_projects WHERE id = $1 AND user_id = $2 AND deleted_at IS NULL FOR UPDATE',
      [projectId, userId],
    )
    const project = projRes.rows[0]
    if (!project) throw new HttpError(404, 'NOT_FOUND', 'studio project not found')
    if (project.status === 'canceled' || project.status === 'paused') {
      throw new HttpError(
        409,
        'STUDIO_BAD_TRANSITION',
        `项目当前状态（${project.status}）不允许执行工作流`,
      )
    }

    // Plan only after acquiring the lock: another tab may have completed
    // the exact take while we were waiting, or changed its dependencies.
    const graph = await store.loadRunGraphTx(c, project)
    const plan = planRun(graph, input)
    const nodeById = plan.nodeById
    orderedNodeIds = plan.orderedNodeIds
    if (orderedNodeIds.length === 0) return
    // An ambiguous provider acknowledgement is not a retry signal. Only
    // a deliberate single-node rerun after checking the result may proceed.
    if (mode !== 'single' && orderedNodeIds.some(id =>
      /^(SOUND_UNCERTAIN|FLOW_(POOL|STUDIO_BROWSER)_UNCERTAIN|FLOW_CLI_EXIT_23):/.test(nodeById.get(id)?.lastError ?? ''),
    )) throw new HttpError(409, 'STUDIO_RESULT_UNCERTAIN', '有生成结果待核实。请先查看作品和积分记录，确认后单独重试该节点。')
    if (mode === 'dirty') {
      if (orderedNodeIds.some(id => {
        const status = nodeById.get(id)?.status
        return status === 'queued' || status === 'running'
      })) throw new HttpError(409, 'STUDIO_WORKFLOW_ACTIVE', '这组节点正在生成，无需重复启动。')
      if (input.restrictToNodeIds) {
        const allowed = new Set([...(input.nodeIds ?? []), ...(input.nodeId ? [input.nodeId] : [])])
        const outside = orderedNodeIds.some(id => !allowed.has(id))
        const missingParent = graph.edges.some(edge => {
          if (!allowed.has(edge.targetNodeId) || allowed.has(edge.sourceNodeId)) return false
          const parent = nodeById.get(edge.sourceNodeId)
          return !parent || parent.stale || parent.status !== 'succeeded'
        })
        if (outside || missingParent) {
          throw new HttpError(409, 'STUDIO_GRAPH_CHANGED', '当前连线还涉及其他待运行节点，请在画布核对范围后再启动。')
        }
      }
    }

    for (const id of orderedNodeIds) {
      const node = nodeById.get(id)
      if (!node || IMMEDIATE_KINDS.has(node.kind)) continue
      validateNodeBeforeEnqueue(
        node,
        graph.edges,
        providers,
        input.creative,
        userId,
        project.settings ?? {},
      )
    }

    const activeTasksRes = await c.query<{ id: string; node_id: string | null }>(
      `SELECT id::text AS id, payload->>'nodeId' AS node_id
         FROM studio_tasks
        WHERE project_id = $1 AND kind = 'workflow_node' AND status IN ('queued', 'leased')`,
      [projectId],
    )
    const activeTaskByNode = new Map<string, string>()
    for (const row of activeTasksRes.rows) {
      if (row.node_id && !activeTaskByNode.has(row.node_id)) {
        activeTaskByNode.set(row.node_id, row.id)
      }
    }

    const stateById = new Map<string, WorkflowNode>(graph.nodes.map((n) => [n.id, { ...n }]))
    const pendingAsyncSet = new Set<string>()
    const readyEntries: WorkflowNode[] = []

    for (const id of orderedNodeIds) {
      const node = stateById.get(id)
      if (!node) continue
      const existingTaskId = activeTaskByNode.get(id)
      if (existingTaskId) {
        pendingAsyncSet.add(id)
        queuedNodeIds.push(id)
        taskIds.push(existingTaskId)
        continue
      }
      const blockedByAsync = graph.edges.some(
        (e) => e.targetNodeId === id && pendingAsyncSet.has(e.sourceNodeId),
      )
      if (IMMEDIATE_KINDS.has(node.kind) && !blockedByAsync) {
        const resolved = await resolveImmediatePayload(
          c,
          projectId,
          userId,
          node,
          graph.edges,
          stateById,
        )
        await persistImmediateNode(
          c,
          projectId,
          id,
          resolved.activeTakeId,
          resolved.outputData,
          runId,
        )
        stateById.set(id, {
          ...node,
          status: 'succeeded',
          stale: false,
          progress: 100,
          progressLabel: '已就绪',
          activeTakeId: resolved.activeTakeId,
          outputData: resolved.outputData,
          lastError: null,
        })
        immediateNodeIds.push(id)
      } else {
        pendingAsyncSet.add(id)
        const label = blockedByAsync ? '等待上游节点完成' : '已入队等待执行'
        await markQueuedNode(c, projectId, id, label, runId)
        if (blockedByAsync) waitingNodeIds.push(id)
        else readyEntries.push(node)
      }
    }

    const cascadeIds = orderedNodeIds.filter((id) => pendingAsyncSet.has(id))
    for (const entry of readyEntries) {
      const affinity = resolveNodeAffinity(providers, userId, entry, project.settings ?? {})
      const payload: WorkflowNodeTaskPayload = {
        nodeId: entry.id,
        runId,
        cascadeIds,
      }
      const enq = await enqueueStudioTask(c, {
        projectId,
        kind: 'workflow_node',
        payload: payload as unknown as Record<string, unknown>,
        idempotencyKey: `wf:${runId}:${entry.id}`,
        ...(affinity ? { affinity } : {}),
      })
      queuedNodeIds.push(entry.id)
      taskIds.push(enq.id)
    }
  })

  if (taskIds.length > 0) input.kick?.(projectId)

  return {
    deliveryReceiptVersion: 1,
    runId,
    orderedNodeIds,
    immediateNodeIds,
    queuedNodeIds,
    waitingNodeIds,
    taskIds,
  }
}

function parseCues(raw: unknown): SubtitleCue[] {
  if (!Array.isArray(raw)) return []
  const out: SubtitleCue[] = []
  for (const item of raw) {
    if (!item || typeof item !== 'object') continue
    const rec = item as Record<string, unknown>
    const startSec = Number(rec.startSec)
    const endSec = Number(rec.endSec)
    const text = str(rec.text)
    if (Number.isFinite(startSec) && Number.isFinite(endSec) && endSec > startSec && text) {
      out.push({ startSec: Math.max(0, startSec), endSec, text })
    }
  }
  return out
}

export async function collectUpstreamInputs(
  db: Pool | PoolClient,
  projectId: string,
  nodeId: string,
  nodes: readonly WorkflowNode[],
  edges: readonly WorkflowEdge[],
): Promise<CollectedInputs> {
  const nodeById = new Map(nodes.map((n) => [n.id, n]))
  const incoming =
    nodeById.get(nodeId)?.kind === 'compose_cut'
      ? orderCompositionEdges(nodes, edges).filter((e) => e.targetNodeId === nodeId)
      : edges.filter((e) => e.targetNodeId === nodeId)
  const takeIds = [
    ...new Set(
      incoming
        .map((e) => nodeById.get(e.sourceNodeId)?.activeTakeId)
        .filter((id): id is string => typeof id === 'string' && UUID_RE.test(id)),
    ),
  ]
  const takeById = new Map<string, TakeMetaRow>()
  if (takeIds.length > 0) {
    const res = await db.query<TakeMetaRow>(
      `SELECT t.id::text AS id, t.blob_sha, t.provider, t.model, t.op, t.meta, t.provider_ref, b.mime
       FROM studio_takes t LEFT JOIN studio_blobs b ON b.sha256 = t.blob_sha
       WHERE t.project_id = $1 AND t.id = ANY($2::uuid[])`,
      [projectId, takeIds],
    )
    for (const row of res.rows) takeById.set(row.id, row)
  }

  const texts: string[] = []
  const images: UpstreamMediaItem[] = []
  let firstFrame: UpstreamMediaItem | null = null
  let lastFrame: UpstreamMediaItem | null = null
  const refImages: UpstreamMediaItem[] = []
  const videos: UpstreamMediaItem[] = []
  const audios: UpstreamMediaItem[] = []
  const cues: SubtitleCue[] = []
  const cueGroups: Array<{ nodeId: string; cues: SubtitleCue[] }> = []
  const byPort = new Map<
    string,
    Array<{ node: WorkflowNode; media: UpstreamMediaItem | null; text: string }>
  >()

  for (const e of incoming) {
    const src = nodeById.get(e.sourceNodeId)
    if (!src) continue
    const out = src.outputData ?? {}
    const take = src.activeTakeId ? takeById.get(src.activeTakeId) : undefined
    const srcText =
      str(out.text) ||
      (src.kind === 'source_prompt' ? str(src.config.text) : '') ||
      str(out.summary)
    const blobSha =
      take?.blob_sha || str(out.blobSha) || (src.kind === 'source_asset' || src.kind === 'source_music' ? str(src.config.blobSha) : '')
    const mime = take?.mime ?? (str(out.mime) || null)
    const takeMeta = (take?.meta as Record<string, unknown> | null) ?? null
    const metaDur = Number(takeMeta?.durationMs)
    const outDur = Number(out.durationMs)
    const durationMs =
      Number.isFinite(metaDur) && metaDur > 0
        ? metaDur
        : Number.isFinite(outDur) && outDur > 0
          ? outDur
          : null
    const metaQa = (takeMeta?.qa as Record<string, unknown> | null) ?? null
    const outQa = (out.qa as Record<string, unknown> | null) ?? null
    const hasAudio =
      typeof metaQa?.hasAudio === 'boolean'
        ? metaQa.hasAudio
        : typeof outQa?.hasAudio === 'boolean'
          ? outQa.hasAudio
          : typeof out.hasAudio === 'boolean'
            ? out.hasAudio
            : undefined
    const flowJob =
      take && studioFlowChannel(take.provider) &&
      take.provider_ref?.table === 'flow_media_jobs'
        ? str(take.provider_ref.id) || undefined
        : undefined
    const resumeSnapshotId =
      str(takeMeta?.resumeSnapshotId) ||
      str(takeMeta?.snapshotId) ||
      undefined

    const media: UpstreamMediaItem | null = blobSha
      ? {
          nodeId: src.id,
          nodeKind: src.kind,
          label: src.label,
          port: e.targetPort,
          takeId: src.activeTakeId,
          blobSha,
          mime,
          durationMs,
          ...(hasAudio !== undefined ? { hasAudio } : {}),
          ...(flowJob ? { flowJob } : {}),
          ...(resumeSnapshotId ? { resumeSnapshotId } : {}),
          ...(srcText ? { text: srcText } : {}),
        }
      : null

    const portBucket = byPort.get(e.targetPort) ?? []
    portBucket.push({ node: src, media, text: srcText })
    byPort.set(e.targetPort, portBucket)

    if ((e.targetPort === 'text' || e.sourcePort === 'text') && srcText) {
      texts.push(srcText)
    }
    if (e.targetPort === 'cues' || e.sourcePort === 'cues') {
      const parsed = parseCues(out.cues)
      cues.push(...parsed)
      if (parsed.length > 0) cueGroups.push({ nodeId: src.id, cues: parsed })
    }

    const mediaKindHint = str(out.mediaKind) || str(src.config.mediaKind)
    const isImg =
      e.targetPort === 'image' ||
      e.targetPort === 'image_end' ||
      e.targetPort === 'image_ref' ||
      e.sourcePort === 'image' ||
      mediaKindHint === 'image' ||
      Boolean(mime?.startsWith('image/'))
    const isVid =
      e.targetPort === 'video' ||
      e.sourcePort === 'video' ||
      mediaKindHint === 'video' ||
      Boolean(mime?.startsWith('video/'))
    const isAud =
      e.targetPort === 'audio' ||
      e.sourcePort === 'audio' ||
      mediaKindHint === 'audio' ||
      Boolean(mime?.startsWith('audio/'))

    if (media) {
      if (e.targetPort === 'image_end') {
        lastFrame = media
      } else if (e.targetPort === 'image_ref') {
        refImages.push(media)
      } else if (
        e.targetPort === 'image' ||
        (e.targetPort !== 'video' && e.targetPort !== 'audio' && isImg && !isVid && !isAud)
      ) {
        images.push(media)
        if (!firstFrame) firstFrame = media
        else refImages.push(media)
      } else if (e.targetPort === 'video' || (e.targetPort !== 'audio' && isVid)) {
        videos.push(media)
      } else if (e.targetPort === 'audio' || isAud) {
        audios.push(media)
      }
    }
  }

  return {
    texts,
    text: texts.join('\n').trim(),
    images,
    firstFrame,
    lastFrame,
    refImages,
    videos,
    audios,
    cues,
    cueGroups,
    byPort,
  }
}

async function openBlobWithCatalogFallback(
  deps: ExecuteDeps,
  userId: bigint,
  sha: string,
): Promise<{ path: string; bytes: number; mime: string; sha: string }> {
  const userBlob = await deps.blobs.open(userId, sha)
  if (userBlob) return userBlob
  const catalogBlob = await deps.blobs.openCatalog(sha)
  if (catalogBlob) return catalogBlob
  throw new MediaProviderError('INPUT_MISSING', false, '上游媒体文件不存在或无访问权限')
}

async function reportNodeProgress(
  pool: Pool,
  projectId: string,
  nodeId: string,
  runId: string,
  progress: number,
  progressLabel: string,
): Promise<void> {
  await pool.query(
    `UPDATE studio_workflow_nodes
     SET status = 'running', progress = $3, progress_label = $4, last_error = NULL, updated_at = NOW()
     WHERE id = $1 AND project_id = $2`,
    [nodeId, projectId, Math.max(0, Math.min(99, Math.trunc(progress))), progressLabel.slice(0, 160)],
  )
  await appendStudioEvent(pool, projectId, 'workflow.node_status', {
    nodeId,
    status: 'running',
    progress,
    progressLabel,
    runId,
  })
}

/** For a task already protected by withLease. Keep live events and snapshots in sync. */
export async function reportWorkflowWait(
  c: PoolClient,
  task: StudioTask,
  label: string,
  waiting = true,
): Promise<void> {
  const { nodeId, runId } = task.payload
  if (task.kind !== 'workflow_node' || typeof nodeId !== 'string') return
  const status = waiting ? 'queued' : 'running'
  const progress = waiting ? 0 : 45
  const r = await c.query(
    `UPDATE studio_workflow_nodes
        SET status=$3, progress=$4, progress_label=$5, last_error=NULL, updated_at=NOW()
      WHERE id=$1 AND project_id=$2 AND status IN ('running','queued')`,
    [nodeId, task.projectId, status, progress, label],
  )
  if (r.rowCount) await appendStudioEvent(c, task.projectId, 'workflow.node_status', {
    nodeId, runId, status, progress, progressLabel: label,
  })
}

async function createNodeTakeAndReserve(
  deps: ExecuteDeps,
  task: StudioTask,
  input: {
    ownerKind: 'bible' | 'final'
    nodeId: string
    runId: string
    provider: string
    model: string
    op: string
    request: Record<string, unknown>
    prompt: string | null
    estCredits: bigint
  },
): Promise<string> {
  // P0-2: idempotently reuse the original take and reservation on re-claim/retry.
  const existingTakeId =
    typeof task.payload.takeId === 'string' && UUID_RE.test(task.payload.takeId)
      ? task.payload.takeId
      : null
  if (existingTakeId && (input.estCredits === 0n || task.reservedCredits > 0n)) {
    return existingTakeId
  }
  const takeId = await withLease(deps.pool, task, async (c) => {
    if (input.estCredits > 0n) {
      const ok = await reserveBudget(c, task.projectId, input.estCredits)
      if (!ok) {
        throw new MediaProviderError(
          'PROJECT_NOT_FOUND',
          false,
          '项目不存在或已删除，无法继续运行此节点',
        )
      }
      await c.query('UPDATE studio_tasks SET reserved_credits = $2, updated_at = NOW() WHERE id = $1', [
        task.id,
        input.estCredits.toString(),
      ])
    }
    const verRes = await c.query<{ next: number }>(
      'SELECT COALESCE(MAX(version), 0) + 1 AS next FROM studio_takes WHERE owner_kind = $1 AND owner_id = $2',
      [input.ownerKind, input.nodeId],
    )
    const id = randomUUID()
    await c.query(
      `INSERT INTO studio_takes(id, project_id, owner_kind, owner_id, version, provider, model, op, inputs, prompt, status, meta)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9::jsonb, $10, 'running', $11::jsonb)`,
      [
        id,
        task.projectId,
        input.ownerKind,
        input.nodeId,
        verRes.rows[0]?.next ?? 1,
        input.provider.slice(0, 32),
        input.model.slice(0, 64),
        input.op.slice(0, 32),
        JSON.stringify(input.request),
        input.prompt ? input.prompt.slice(0, 8000) : null,
        JSON.stringify({ workflowNodeId: input.nodeId, runId: input.runId }),
      ],
    )
    await c.query('UPDATE studio_tasks SET payload = payload || $2::jsonb WHERE id = $1', [
      task.id,
      JSON.stringify({ takeId: id, providerId: input.provider }),
    ])
    return id
  })
  task.payload = { ...task.payload, takeId, providerId: input.provider }
  if (input.estCredits > 0n) task.reservedCredits = input.estCredits
  return takeId
}

async function runProviderMediaNode(
  deps: ExecuteDeps,
  task: StudioTask,
  signal: AbortSignal,
  input: {
    node: WorkflowNode
    runId: string
    userId: bigint
    provider: MediaProvider
    req: MediaRequest
    mediaKind: 'image' | 'video' | 'audio'
    progressLabel: string
    extraOutput?: Record<string, unknown>
  },
): Promise<NodeExecutionOutcome> {
  if (task.failover) {
    throw new MediaProviderError('PROVIDER_OFFLINE', false, `${input.provider.label} 桥接离线超时`)
  }
  const est = input.provider.estimateMaxCost(input.req)
  const takeId = await createNodeTakeAndReserve(deps, task, {
    ownerKind: 'bible',
    nodeId: input.node.id,
    runId: input.runId,
    provider: input.provider.id,
    model: input.req.model ?? '',
    op: input.req.op,
    request: input.req as unknown as Record<string, unknown>,
    prompt: input.req.prompt ?? input.req.text ?? null,
    estCredits: est,
  })

  await reportNodeProgress(deps.pool, task.projectId, input.node.id, input.runId, 45, input.progressLabel)

  let result: MediaResult
  try {
    result = await input.provider.run(
      {
        userId: input.userId,
        execRequestId: task.execRequestId,
        maxCostCredits: task.reservedCredits > 0n ? task.reservedCredits : est,
        signal,
        onQueueChange: (waiting) => withLease(deps.pool, task, (c) =>
          reportWorkflowWait(c, task, waiting ? '排队中，等待 Flow 服务窗口' : input.progressLabel, waiting)),
        readInput: async (sha) => {
          const f = await openBlobWithCatalogFallback(deps, input.userId, sha)
          return readFile(f.path)
        },
      },
      input.req,
    )
  } catch (err) {
    if (signal.aborted) throw new LeaseLostError()
    throw err
  }

  const first = result.outputs[0]
  if (!first) {
    throw new MediaProviderError('NO_OUTPUT', false, `${input.provider.label} 未返回媒体结果`)
  }
  const stored = await deps.blobs.put({
    userId: input.userId,
    mime: first.mime,
    maxBytes: first.bytes.length,
    source: first.bytes,
    ref: { kind: 'take', id: takeId },
  })
  const durationMs =
    first.durationMs ??
    (input.mediaKind === 'audio' ? (audioDurationMs(first.mime, first.bytes) ?? undefined) : undefined)
  return {
    activeTakeId: takeId,
    takeId,
    blobSha: stored.sha,
    costCredits: result.costCredits,
    providerRef: result.providerRef,
    model: result.model,
    overReservation: result.overReservation,
    takeMeta: {
      workflowNodeId: input.node.id,
      runId: input.runId,
      ...(result.meta ?? {}),
      ...(durationMs ? { durationMs } : {}),
    },
    outputData: {
      mediaKind: input.mediaKind,
      blobSha: stored.sha,
      mime: first.mime,
      takeId,
      provider: input.provider.id,
      model: result.model,
      ...(durationMs ? { durationMs } : {}),
      ...(input.extraOutput ?? {}),
    },
  }
}

async function releaseFailedCreativeAttempt(
  deps: ExecuteDeps,
  task: StudioTask,
  errCode: string,
): Promise<void> {
  const existingTakeId =
    typeof task.payload.takeId === 'string' && UUID_RE.test(task.payload.takeId)
      ? task.payload.takeId
      : null
  if (!existingTakeId && task.reservedCredits <= 0n) return
  const safeCode = errCode.replace(/[^A-Z0-9_]/g, '_').slice(0, 64) || 'FAILED'
  await withLease(deps.pool, task, async (c) => {
    await c.query('SELECT 1 FROM studio_projects WHERE id = $1 FOR UPDATE', [task.projectId])
    if (existingTakeId) {
      await c.query(
        `UPDATE studio_takes
         SET status = 'failed', error_code = $2, cost_credits = 0, finished_at = NOW()
         WHERE id = $1 AND status IN ('queued','running')`,
        [existingTakeId, safeCode],
      )
    }
    if (task.reservedCredits > 0n) {
      await bookTaskCharge(c, task, 0n, { release: true })
    }
    await c.query(
      "UPDATE studio_tasks SET payload = payload - 'takeId' - 'providerId' WHERE id = $1",
      [task.id],
    )
  })
  const { takeId: _dropTake, providerId: _dropProvider, ...nextPayload } = task.payload
  task.payload = nextPayload
  task.reservedCredits = 0n
}

async function runCreativeNode(
  deps: ExecuteDeps,
  task: StudioTask,
  signal: AbortSignal,
  input: {
    node: WorkflowNode
    runId: string
    userId: bigint
    uid: string
    job: CreativeJob
    source?: { bytes?: Buffer; mime?: string; durationMs?: number; flowJob?: string }
    sharedAudio?: boolean
    op: string
    mediaKind: 'audio' | 'video' | 'image' | 'cues'
    progressLabel: string
    passthroughTakeId?: string | null
    extraOutput?: Record<string, unknown>
  },
): Promise<NodeExecutionOutcome> {
  const creative = deps.creative
  if (!creative?.allowed(input.uid)) {
    throw new MediaProviderError(
      'STUDIO_PROVIDER_UNCONFIGURED',
      false,
      '当前实例未开通 Creative 媒体生成服务',
    )
  }
  const billingEnabled = deps.creativeBilling !== false
  const price = billingEnabled ? creativeJobCreditPrice(input.job) : 0n
  const sound = isSoundJob(input.job)
  const model = sound ? providerFor(input.job) : input.job.kind
  const existingTakeId =
    typeof task.payload.takeId === 'string' && UUID_RE.test(task.payload.takeId)
      ? task.payload.takeId
      : null
  const needReserveTake =
    input.mediaKind !== 'cues' && price > 0n && !(existingTakeId && task.reservedCredits > 0n)
  const needAudio = input.sharedAudio === true && task.payload.audioReserved !== true
  let reservedTakeId: string | null = existingTakeId
  // Atomically verify user/org balance, reserve shared audio quota, and reserve project budget
  // + create the running take before hitting any upstream provider.
  if (needReserveTake || needAudio) {
    const audioCount = input.job.kind === 'voice' ? speechParts(input.job.prompt).length : 1
    try {
      const prepared = await withLease(deps.pool, task, async (c) => {
        await c.query('SELECT 1 FROM studio_projects WHERE id = $1 FOR UPDATE', [task.projectId])
        if (needReserveTake) {
          await ensureCreativeSpendableBalance(c, input.uid, price)
        }
        if (needAudio) {
          await reserveAudio(c, input.uid, audioCount)
        }
        const payloadPatch: Record<string, unknown> = {}
        let createdTakeId: string | null = null
        if (needReserveTake) {
          const ok = await reserveBudget(c, task.projectId, price)
          if (!ok) {
            throw new MediaProviderError(
              'PROJECT_NOT_FOUND',
              false,
              '项目不存在或已删除，无法继续运行此节点',
            )
          }
          await c.query(
            'UPDATE studio_tasks SET reserved_credits = $2, updated_at = NOW() WHERE id = $1',
            [task.id, price.toString()],
          )
          const verRes = await c.query<{ next: number }>(
            'SELECT COALESCE(MAX(version), 0) + 1 AS next FROM studio_takes WHERE owner_kind = $1 AND owner_id = $2',
            ['bible', input.node.id],
          )
          createdTakeId = randomUUID()
          await c.query(
            `INSERT INTO studio_takes(id, project_id, owner_kind, owner_id, version, provider, model, op, inputs, prompt, status, meta)
             VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9::jsonb, $10, 'running', $11::jsonb)`,
            [
              createdTakeId,
              task.projectId,
              'bible',
              input.node.id,
              verRes.rows[0]?.next ?? 1,
              'studio-creative',
              model.slice(0, 64),
              input.op.slice(0, 32),
              JSON.stringify(input.job),
              'prompt' in input.job ? input.job.prompt.slice(0, 8000) : null,
              JSON.stringify({ workflowNodeId: input.node.id, runId: input.runId }),
            ],
          )
          payloadPatch.takeId = createdTakeId
          payloadPatch.providerId = 'studio-creative'
        }
        if (needAudio) {
          payloadPatch.audioReserved = true
          payloadPatch.sharedAudio = true
        }
        await c.query('UPDATE studio_tasks SET payload = payload || $2::jsonb WHERE id = $1', [
          task.id,
          JSON.stringify(payloadPatch),
        ])
        return { payloadPatch, createdTakeId }
      })
      task.payload = { ...task.payload, ...prepared.payloadPatch }
      if (needReserveTake) {
        task.reservedCredits = price
        if (prepared.createdTakeId) reservedTakeId = prepared.createdTakeId
      }
    } catch (err) {
      if (err instanceof HttpError) {
        throw new MediaProviderError(err.code, err.code === 'STUDIO_AUDIO_BUSY', err.message)
      }
      throw err
    }
  }
  await reportNodeProgress(deps.pool, task.projectId, input.node.id, input.runId, 45, input.progressLabel)
  const out = await creative.run(
    input.uid,
    input.job,
    sound ? { soundRequestId: task.id } : input.source ?? {},
    signal,
    input.sharedAudio === true,
  )
  signal.throwIfAborted()

  if (input.mediaKind === 'cues') {
    const cues: Cue[] = out.cues ?? []
    const transcript = cues.map((c) => c.text).join('\n')
    return {
      activeTakeId: input.passthroughTakeId ?? null,
      costCredits: 0n,
      outputData: {
        mediaKind: 'cues',
        cues,
        text: transcript,
        cueCount: cues.length,
        durationMs: out.durationMs ?? input.source?.durationMs ?? null,
      },
    }
  }

  if (!out.bytes) {
    throw new MediaProviderError('NO_OUTPUT', false, '创作服务未返回媒体数据')
  }
  const takeId =
    reservedTakeId ??
    (await createNodeTakeAndReserve(deps, task, {
      ownerKind: 'bible',
      nodeId: input.node.id,
      runId: input.runId,
      provider: 'studio-creative',
      model,
      op: input.op,
      request: input.job as unknown as Record<string, unknown>,
      prompt: 'prompt' in input.job ? input.job.prompt : null,
      estCredits: 0n,
    }))
  const stored = await deps.blobs.put({
    userId: input.userId,
    mime: out.mime,
    maxBytes: out.bytes.length,
    source: out.bytes,
    ref: { kind: 'take', id: takeId },
  })
  const commit = musicCommit(out.bytes)
  const durationMs =
    out.durationMs ??
    (input.mediaKind === 'audio' ? (audioDurationMs(out.mime, out.bytes) ?? undefined) : undefined)
  return {
    activeTakeId: takeId,
    takeId,
    blobSha: stored.sha,
    costCredits: price,
    model,
    ...(price > 0n
      ? {
          creativeCharge: {
            uid: input.uid,
            price,
            jobKind: input.job.kind,
            provider: providerFor(input.job),
          },
        }
      : {}),
    afterCommit: commit
      ? async () => {
          const saved = await deps.blobs.open(input.userId, stored.sha).catch(() => null)
          if (saved) await commit(saved.path, saved.sha)
        }
      : undefined,
    takeMeta: {
      workflowNodeId: input.node.id,
      runId: input.runId,
      ...(durationMs ? { durationMs } : {}),
      ...(input.extraOutput ?? {}),
    },
    outputData: {
      mediaKind: input.mediaKind,
      blobSha: stored.sha,
      mime: out.mime,
      takeId,
      provider: 'studio-creative',
      ...(durationMs ? { durationMs } : {}),
      ...(input.extraOutput ?? {}),
    },
  }
}

async function runQaInspectNode(
  deps: ExecuteDeps,
  task: StudioTask,
  signal: AbortSignal,
  input: {
    node: WorkflowNode
    runId: string
    userId: bigint
    projectSettings: Record<string, unknown>
    inputs: CollectedInputs
  },
): Promise<NodeExecutionOutcome> {
  if (!deps.grok) {
    throw new MediaProviderError(
      'STUDIO_PROVIDER_UNCONFIGURED',
      false,
      '视觉质检模型未配置，请先配置导演模型通道',
    )
  }
  const video = input.inputs.videos[0]
  const image = input.inputs.images[0]
  const media = image ?? video
  if (!media) {
    throw new MediaProviderError('INVALID_INPUT', false, '请先连接待质检的图片或视频节点')
  }

  // P0-3: reserve director budget before user-billed visual QA call (idempotent on retry).
  if (task.payload.qaReserved !== true) {
    const reserved = await withLease(deps.pool, task, async (c) => {
      const r = await reserveDirectorStep(c, deps.qa, task.projectId)
      if (r === 'budget') {
        throw new MediaProviderError(
          'PROJECT_NOT_FOUND',
          false,
          '项目不存在或已删除，无法执行视觉质检',
        )
      }
      if (r === 'unpriced') {
        throw new MediaProviderError('QA_UNPRICED', false, '无法估算视觉质检费用，已拦截执行')
      }
      if (r.est > 0n) {
        await c.query('UPDATE studio_tasks SET reserved_credits = $2, updated_at = NOW() WHERE id = $1', [
          task.id,
          r.est.toString(),
        ])
      }
      await c.query('UPDATE studio_tasks SET payload = payload || $2::jsonb WHERE id = $1', [
        task.id,
        JSON.stringify({ providerId: workflowQaCharge.providerId, qaReserved: true }),
      ])
      return r.est
    })
    task.payload = { ...task.payload, providerId: workflowQaCharge.providerId, qaReserved: true }
    if (reserved > 0n) task.reservedCredits = reserved
  }

  await reportNodeProgress(deps.pool, task.projectId, input.node.id, input.runId, 40, '正在提取画面执行视觉质检...')

  const refAnchors = input.inputs.refImages.slice(0, 2)
  const refBuffers = await Promise.all(
    refAnchors.map(async (ref) => {
      const f = await openBlobWithCatalogFallback(deps, input.userId, ref.blobSha)
      return readFile(f.path)
    }),
  )

  let imageBuf: Buffer
  let mediaType: 'image/png' | 'image/jpeg' | 'image/gif' | 'image/webp' = 'image/jpeg'
  if (image) {
    const f = await openBlobWithCatalogFallback(deps, input.userId, image.blobSha)
    const rawBuf = await readFile(f.path)
    if (refBuffers.length > 0) {
      const sheet = await contactSheet([rawBuf], refBuffers)
      imageBuf = sheet.jpeg
      mediaType = 'image/jpeg'
    } else {
      imageBuf = rawBuf
      mediaType = VISION_MEDIA_TYPES.has(f.mime)
        ? (f.mime as 'image/png' | 'image/jpeg' | 'image/gif' | 'image/webp')
        : 'image/jpeg'
    }
  } else {
    const runner = deps.compose
    if (!runner?.configured()) {
      throw new MediaProviderError(
        'STUDIO_PROVIDER_UNCONFIGURED',
        false,
        '视频抽帧沙箱未配置，暂无法对视频执行视觉质检',
      )
    }
    const sec = Math.max(1, (video!.durationMs ?? 5000) / 1000)
    const jobId = `wfq-${task.id}-e${task.epoch}`
    try {
      const { inDir } = await runner.prepare(jobId)
      const f = await openBlobWithCatalogFallback(deps, input.userId, video!.blobSha)
      await copyFile(f.path, join(inDir, 'clip.mp4'))
      const times = CLIP_POINTS.map((p) => round2(p * sec))
      const out = await runner.run(jobId, { op: 'frames', file: 'clip.mp4', times }, signal)
      const frames = await Promise.all(
        times.map(async (_t, i) => {
          const item = out.outputs.find((o) => o.name === `frame-${i}.png`)
          if (!item) throw new MediaProviderError('QA_FRAMES', true, '视频抽帧失败')
          return readFile(item.path)
        }),
      )
      const sheet = await contactSheet(frames, refBuffers)
      imageBuf = sheet.jpeg
      mediaType = 'image/jpeg'
    } finally {
      await runner.cleanup(jobId).catch(() => {
        /* ignore cleanup error */
      })
    }
  }

  const criteria = [input.inputs.text, str(input.node.config.criteria)]
    .filter(Boolean)
    .join('；')
  const anchorGuide =
    refBuffers.length > 0
      ? `图中左侧 F1${image ? '' : '–F4'} 为待检画面，右侧 R1${refBuffers.length > 1 ? `–R${refBuffers.length}` : ''} 为跨镜一致性锚点参考图。请重点核验：人物身份/服装一致性、场景光影连贯性、衔接跳变。`
      : ''
  const prompt = [
    '你是专业影视视觉质检员，请严格审查输入画面。',
    anchorGuide,
    criteria ? `重点检查标准：${criteria}` : '检查构图、主体一致性、光影自然度、手脚畸变和文字乱码。',
    '请只输出一个 JSON 对象，不要附加 Markdown 或解释：',
    '{"passed":true,"score":0.9,"issues":["若无问题留空数组"],"summary":"一句简短中文结论"}',
  ]
    .filter(Boolean)
    .join('\n')

  const res = await deps.grok({
    userId: input.userId,
    containerId: null,
    requestId: task.execRequestId,
    attempt: Math.max(0, task.attempts - 1),
    model: directorModelOf(input.projectSettings),
    prompt,
    image: { mediaType, data: imageBuf.toString('base64') },
    billTo: 'user',
    signal,
  })
  const charged = await workflowQaCharge.read(deps.pool, input.userId, task.execRequestId).catch(() => 0n)
  const parsed = parseQaInspectJson(res.text)
  return {
    activeTakeId: media.takeId,
    costCredits: charged,
    outputData: {
      passed: parsed.passed,
      score: parsed.score,
      issues: parsed.issues,
      summary: parsed.summary,
      mediaKind: image ? 'image' : 'video',
      blobSha: media.blobSha,
      mime: media.mime,
      takeId: media.takeId,
      ...(media.durationMs ? { durationMs: media.durationMs } : {}),
      anchorCount: refBuffers.length,
      model: res.model,
      costCredits: charged.toString(),
    },
  }
}

function parseQaInspectJson(raw: string): {
  passed: boolean
  score: number
  issues: string[]
  summary: string
} {
  const start = raw.indexOf('{')
  const end = raw.lastIndexOf('}')
  if (start >= 0 && end > start) {
    try {
      const obj = JSON.parse(raw.slice(start, end + 1)) as Record<string, unknown>
      const scoreRaw = Number(obj.score)
      const score = Number.isFinite(scoreRaw)
        ? round2(scoreRaw > 1 ? Math.min(1, scoreRaw / 100) : Math.max(0, scoreRaw))
        : 0.75
      const passed = typeof obj.passed === 'boolean' ? obj.passed : score >= 0.75
      const issues = Array.isArray(obj.issues)
        ? obj.issues
            .map((item) =>
              typeof item === 'string'
                ? item.trim()
                : item && typeof item === 'object' && typeof (item as { what?: unknown }).what === 'string'
                  ? String((item as { what: string }).what).trim()
                  : '',
            )
            .filter(Boolean)
            .slice(0, 8)
        : []
      const summary = str(obj.summary) || (passed ? '画面质量通过质检' : '画面存在待优化问题')
      return { passed, score, issues, summary }
    } catch {
      /* fall through to plain summary */
    }
  }
  return {
    passed: true,
    score: 0.75,
    issues: [],
    summary: raw.trim().slice(0, 200) || '视觉质检已完成',
  }
}

function gainToDb(gain: number): number {
  const clamped = Math.max(0.03, Math.min(2, gain))
  return Math.max(-30, Math.min(6, Math.round(20 * Math.log10(clamped) * 10) / 10))
}

const VIDEO_PASSTHROUGH_KINDS: ReadonlySet<WorkflowNodeKind> = new Set([
  'qa_inspect',
  'proc_upscale',
  'compare_select',
])

function collectVideoChainIds(
  startId: string | undefined,
  nodeById: ReadonlyMap<string, WorkflowNode>,
  edges: readonly WorkflowEdge[],
): Set<string> {
  const ids = new Set<string>()
  let cur = startId
  while (cur && !ids.has(cur)) {
    ids.add(cur)
    const n = nodeById.get(cur)
    if (!n || !VIDEO_PASSTHROUGH_KINDS.has(n.kind)) break
    const incoming = edges.filter((e) => e.targetNodeId === cur)
    const nextEdge =
      n.kind === 'compare_select'
        ? (incoming.find(
            (e) =>
              e.targetPort ===
              (str(n.outputData?.selectedSlot) || str(n.config.selectedSlot) || 'in_a'),
          ) ?? incoming[0])
        : (incoming.find((e) => e.targetPort === 'video') ?? incoming[0])
    cur = nextEdge?.sourceNodeId
  }
  return ids
}

function traceVideoSourceNodeId(
  startId: string | undefined,
  nodeById: ReadonlyMap<string, WorkflowNode>,
  edges: readonly WorkflowEdge[],
): string | undefined {
  let cur = startId
  const seen = new Set<string>()
  while (cur && !seen.has(cur)) {
    seen.add(cur)
    const n = nodeById.get(cur)
    if (!n || !VIDEO_PASSTHROUGH_KINDS.has(n.kind)) return cur
    const incoming = edges.filter((e) => e.targetNodeId === cur)
    const nextEdge =
      n.kind === 'compare_select'
        ? (incoming.find(
            (e) =>
              e.targetPort ===
              (str(n.outputData?.selectedSlot) || str(n.config.selectedSlot) || 'in_a'),
          ) ?? incoming[0])
        : (incoming.find((e) => e.targetPort === 'video') ?? incoming[0])
    if (!nextEdge) return cur
    cur = nextEdge.sourceNodeId
  }
  return cur
}

function traceAudioSourceNodeId(
  startId: string | undefined,
  nodeById: ReadonlyMap<string, WorkflowNode>,
  edges: readonly WorkflowEdge[],
): string | undefined {
  let cur = startId
  const seen = new Set<string>()
  while (cur && !seen.has(cur)) {
    seen.add(cur)
    const n = nodeById.get(cur)
    if (!n || n.kind !== 'compare_select') return cur
    const incoming = edges.filter((e) => e.targetNodeId === cur)
    const slot = str(n.outputData?.selectedSlot) || str(n.config.selectedSlot) || 'in_a'
    const nextEdge = incoming.find((e) => e.targetPort === slot) ?? incoming[0]
    if (!nextEdge) return cur
    cur = nextEdge.sourceNodeId
  }
  return cur
}

async function runComposeCutNode(
  deps: ExecuteDeps,
  task: StudioTask,
  signal: AbortSignal,
  input: {
    node: WorkflowNode
    runId: string
    userId: bigint
    projectAspect: '16:9' | '9:16' | '1:1'
    projectSettings: Record<string, unknown>
    nodes: readonly WorkflowNode[]
    edges: readonly WorkflowEdge[]
    inputs: CollectedInputs
  },
): Promise<NodeExecutionOutcome> {
  const runner = deps.compose
  if (!runner?.configured()) {
    throw new MediaProviderError(
      'STUDIO_PROVIDER_UNCONFIGURED',
      false,
      '多轨合成沙箱（FFmpeg）未配置，暂无法导出成片',
    )
  }

  const saved = (input.projectSettings.workflowTimeline ?? DEFAULT_TIMELINE) as Partial<WorkflowTimeline>
  // A new branch must not render a previous branch's saved clips/voice.
  const rawTimeline = saved.composeNodeId && saved.composeNodeId !== input.node.id ? DEFAULT_TIMELINE : saved
  const timelineClips = Array.isArray(rawTimeline.clips) ? rawTimeline.clips : []
  const timelineAudio = Array.isArray(rawTimeline.audioTracks) ? rawTimeline.audioTracks : []
  const nodeById = new Map(input.nodes.map((n) => [n.id, n]))
  const videoByNode = new Map(input.inputs.videos.map((v) => [v.nodeId, v]))

  // Resolve video clips: prefer explicit workflowTimeline clips when populated, else connected upstream videos
  const files: Record<string, string> = {}
  const texts: Record<string, string> = {}
  const clips: ComposeSpec['clips'] = []
  const clipNodeIds: Array<string | undefined> = []
  const clipKnownHasAudio: Array<boolean | undefined> = []
  const clipTransitions: Array<'cut' | 'fade' | 'dissolve' | undefined> = []
  let usedTimelineClips = false
  let useFade = false
  let totalSec = 0

  if (timelineClips.length > 0) {
    const timelineTakeIds = [
      ...new Set(
        timelineClips
          .map((c) => c.takeId || (c.nodeId ? nodeById.get(c.nodeId)?.activeTakeId : undefined))
          .filter((id): id is string => typeof id === 'string' && UUID_RE.test(id)),
      ),
    ]
    const shaByTake = new Map<string, string>()
    if (timelineTakeIds.length > 0) {
      const r = await deps.pool.query<{ id: string; blob_sha: string | null }>(
        'SELECT id::text AS id, blob_sha FROM studio_takes WHERE project_id = $1 AND id = ANY($2::uuid[])',
        [task.projectId, timelineTakeIds],
      )
      for (const row of r.rows) if (row.blob_sha) shaByTake.set(row.id, row.blob_sha)
    }
    for (const clip of timelineClips) {
      const refNode = clip.nodeId ? nodeById.get(clip.nodeId) : undefined
      const sha =
        str(clip.blobSha) ||
        (clip.takeId ? shaByTake.get(clip.takeId) : undefined) ||
        (refNode?.activeTakeId ? shaByTake.get(refNode.activeTakeId) : undefined) ||
        str(refNode?.outputData?.blobSha)
      if (!sha) continue
      const inSec = Math.max(0, round2(Number(clip.inSec) || 0))
      const rawOut = Math.max(inSec + 0.5, round2(Number(clip.outSec) || Number(clip.durationSec) || 5))
      const name = `v${clips.length}.mp4`
      files[name] = sha
      clips.push({ file: name, inSec, outSec: rawOut })
      clipNodeIds.push(clip.nodeId)
      const outQa = (refNode?.outputData?.qa as Record<string, unknown> | null) ?? null
      const knownAudio =
        (clip.nodeId ? videoByNode.get(clip.nodeId)?.hasAudio : undefined) ??
        (typeof outQa?.hasAudio === 'boolean'
          ? outQa.hasAudio
          : typeof refNode?.outputData?.hasAudio === 'boolean'
            ? refNode.outputData.hasAudio
            : undefined)
      clipKnownHasAudio.push(knownAudio)
      const explicitClipTrans =
        clip.transition === 'cut' || clip.transition === 'fade' || clip.transition === 'dissolve'
          ? clip.transition
          : undefined
      clipTransitions.push(explicitClipTrans)
      totalSec += rawOut - inSec
      if (explicitClipTrans === 'fade' || explicitClipTrans === 'dissolve') useFade = true
    }
    if (clips.length > 0) usedTimelineClips = true
  }

  if (clips.length === 0) {
    for (const v of input.inputs.videos) {
      const dur = Math.max(0.5, round2((v.durationMs ?? 5000) / 1000))
      const name = `v${clips.length}.mp4`
      files[name] = v.blobSha
      clips.push({ file: name, inSec: 0, outSec: dur })
      clipNodeIds.push(v.nodeId)
      clipKnownHasAudio.push(v.hasAudio)
      totalSec += dur
    }
  }

  if (clips.length === 0) {
    throw new MediaProviderError(
      'INVALID_INPUT',
      false,
      '成片合成节点缺少视频输入，请至少连接一个已生成的视频节点',
    )
  }

  // Detect tail-frame relay seams (clip i's gen_video.image <- proc_extract_frame <- clip i-1).
  const isRelay: boolean[] = clips.map(() => false)
  for (let i = 1; i < clips.length; i++) {
    const curOriginId = traceVideoSourceNodeId(clipNodeIds[i], nodeById, input.edges)
    const curOrigin = curOriginId ? nodeById.get(curOriginId) : undefined
    if (curOrigin?.kind !== 'gen_video') continue
    const firstFrameEdge = input.edges.find(
      (e) => e.targetNodeId === curOrigin.id && e.targetPort === 'image',
    )
    const extNode = firstFrameEdge ? nodeById.get(firstFrameEdge.sourceNodeId) : undefined
    if (extNode?.kind !== 'proc_extract_frame') continue
    const extVidEdge = input.edges.find(
      (e) => e.targetNodeId === extNode.id && e.targetPort === 'video',
    )
    if (!extVidEdge) continue
    const prevChain = collectVideoChainIds(clipNodeIds[i - 1], nodeById, input.edges)
    const extOrigin = traceVideoSourceNodeId(extVidEdge.sourceNodeId, nodeById, input.edges)
    if (prevChain.has(extVidEdge.sourceNodeId) || (extOrigin ? prevChain.has(extOrigin) : false)) {
      isRelay[i] = true
    }
  }

  const rawSeamTrim = Number(input.node.config.seamTrimSec)
  const explicitSeamTrim =
    Number.isFinite(rawSeamTrim) && rawSeamTrim > 0 ? round2(Math.min(0.25, rawSeamTrim)) : 0
  const AUTO_RELAY_SEAM_TRIM_SEC = 0.08
  let appliedAutoRelayTrim = false
  if (clips.length > 1) {
    for (let i = 1; i < clips.length; i++) {
      const trimSec =
        explicitSeamTrim > 0 ? explicitSeamTrim : isRelay[i] ? AUTO_RELAY_SEAM_TRIM_SEC : 0
      if (trimSec <= 0) continue
      const c = clips[i]!
      const nextIn = round2(c.inSec + trimSec)
      if (c.outSec - nextIn >= 0.5) {
        totalSec -= nextIn - c.inSec
        c.inSec = nextIn
        if (explicitSeamTrim === 0) appliedAutoRelayTrim = true
      }
    }
    totalSec = round2(Math.max(0.5, totalSec))
  }
  const seamTrimSec =
    explicitSeamTrim > 0 ? explicitSeamTrim : appliedAutoRelayTrim ? AUTO_RELAY_SEAM_TRIM_SEC : 0

  const rawGrade = str(input.node.config.grade)
  const grade: NonNullable<ComposeSpec['grade']> =
    rawGrade === 'warm' || rawGrade === 'cool' || rawGrade === 'film' ? rawGrade : 'none'

  const rawTransition = str(input.node.config.transition)
  const explicitTransition: 'auto' | 'fade' | 'cut' | null =
    rawTransition === 'auto' || rawTransition === 'fade' || rawTransition === 'cut'
      ? rawTransition
      : null
  const rawTransDur = Number(input.node.config.transitionDurSec)
  const configuredTransDur = Number.isFinite(rawTransDur)
    ? round2(Math.max(0.2, Math.min(1, rawTransDur)))
    : 0.35

  const hasPerClipTransition =
    usedTimelineClips && clipTransitions.slice(1).some((t) => t !== undefined)
  let specTransitions: NonNullable<ComposeSpec['transitions']> = { kind: 'cut' }
  let transitionMode: 'auto' | 'fade' | 'cut' = explicitTransition ?? 'auto'
  if (clips.length <= 1) {
    specTransitions = { kind: 'cut' }
    transitionMode = explicitTransition ?? 'cut'
  } else if (
    usedTimelineClips &&
    (explicitTransition === null ||
      (explicitTransition === 'auto' && (hasPerClipTransition || useFade)))
  ) {
    if (hasPerClipTransition) {
      let anyFade = false
      for (let i = 1; i < clips.length; i++) {
        const t = clipTransitions[i]
        const seam: 'cut' | 'fade' = t === 'fade' || t === 'dissolve' ? 'fade' : 'cut'
        clips[i]!.seam = seam
        if (seam === 'fade') anyFade = true
      }
      specTransitions = anyFade ? { kind: 'fade', durSec: configuredTransDur } : { kind: 'cut' }
      transitionMode = anyFade ? 'fade' : 'cut'
    } else {
      specTransitions = useFade ? { kind: 'fade', durSec: configuredTransDur } : { kind: 'cut' }
      transitionMode = useFade ? 'fade' : 'cut'
    }
  } else if (transitionMode === 'cut') {
    specTransitions = { kind: 'cut' }
  } else if (transitionMode === 'fade') {
    specTransitions = { kind: 'fade', durSec: configuredTransDur }
  } else {
    // 'auto': fade independent cuts, hard-cut tail-frame relays
    let anyFade = false
    for (let i = 1; i < clips.length; i++) {
      const seam: 'cut' | 'fade' = isRelay[i] ? 'cut' : 'fade'
      clips[i]!.seam = seam
      if (seam === 'fade') anyFade = true
    }
    specTransitions = anyFade ? { kind: 'fade', durSec: configuredTransDur } : { kind: 'cut' }
  }

  // Track exact per-clip timeline start & total expectedSec matching compose/spec.ts.
  const clipDurations = clips.map((c) => c.outSec - c.inSec)
  const clipSeams: Array<'cut' | 'fade'> = clips
    .slice(1)
    .map((c) => c.seam ?? specTransitions.kind)
  const hasAnyFade = clips.length > 1 && clipSeams.some((s) => s === 'fade')
  const effectiveFadeDur = hasAnyFade
    ? Math.min(specTransitions.durSec ?? 0.4, ...clipDurations.map((d) => d / 2))
    : 0
  const clipStartSec: number[] = [0]
  let timelineCursor = clipDurations[0] ?? 0
  let fadeCount = 0
  for (let i = 1; i < clips.length; i++) {
    if (clipSeams[i - 1] === 'fade') {
      const start = Math.max(0, timelineCursor - effectiveFadeDur)
      clipStartSec.push(round2(start))
      timelineCursor = start + clipDurations[i]!
      fadeCount += 1
    } else {
      clipStartSec.push(round2(timelineCursor))
      timelineCursor += clipDurations[i]!
    }
  }
  const expectedSec = round2(Math.max(0.5, totalSec - effectiveFadeDur * fadeCount))

  const clipStartByNodeId = new Map<string, number>()
  for (let i = 0; i < clips.length; i++) {
    const startOffset = round2(Math.max(0, (clipStartSec[i] ?? 0) - clips[i]!.inSec))
    for (const id of collectVideoChainIds(clipNodeIds[i], nodeById, input.edges)) {
      if (!clipStartByNodeId.has(id)) clipStartByNodeId.set(id, startOffset)
    }
  }

  const voice: NonNullable<ComposeSpec['voice']> = []
  const voiceStartByNodeId = new Map<string, number>()
  let music: ComposeSpec['music']
  const duckingEnabled = input.node.config.ducking !== false

  if (timelineAudio.length > 0) {
    const audioByNode = new Map(input.inputs.audios.map((a) => [a.nodeId, a]))
    for (const track of timelineAudio) {
      if (track.muted || (typeof track.gain === 'number' && track.gain <= 0.01)) continue
      const matched = track.nodeId ? audioByNode.get(track.nodeId) : undefined
      const refNode = track.nodeId ? nodeById.get(track.nodeId) : undefined
      const sha = matched?.blobSha || str(refNode?.outputData?.blobSha)
      if (!sha) continue
      const ext = AUDIO_EXT[matched?.mime ?? str(refNode?.outputData?.mime)] ?? 'mp3'
      if (track.kind === 'music' && !music) {
        const name = `m.${ext}`
        files[name] = sha
        music = {
          file: name,
          gainDb: gainToDb(typeof track.gain === 'number' ? track.gain : 0.45),
          duckDb: track.ducking !== false && duckingEnabled ? 12 : 0,
          fadeInSec: Math.max(0, Math.min(5, Number(track.fadeInSec) || 0.8)),
          fadeOutSec: Math.max(0, Math.min(5, Number(track.fadeOutSec) || 1.5)),
          ...(track.startSec > 0 ? { startSec: round2(track.startSec) } : {}),
        }
      } else {
        const name = `a${voice.length}.${ext}`
        const startSec = Math.max(0, Math.min(600, round2(Number(track.startSec) || 0)))
        const rawIn = Number(track.inSec)
        const inSec =
          track.inSec !== undefined && Number.isFinite(rawIn) && rawIn >= 0
            ? round2(Math.min(600, rawIn))
            : undefined
        const rawOut = Number(track.outSec)
        const clampedOut =
          track.outSec !== undefined && Number.isFinite(rawOut)
            ? round2(Math.min(600, rawOut))
            : undefined
        const outSec =
          clampedOut !== undefined && clampedOut > (inSec ?? 0) ? clampedOut : undefined
        const rawTrackDur = Number(track.durationSec)
        const rawMatchedDur =
          matched?.durationMs !== null &&
          matched?.durationMs !== undefined &&
          Number.isFinite(matched.durationMs) &&
          matched.durationMs > 0
            ? matched.durationMs / 1000
            : Number.NaN
        const rawRefDur =
          typeof refNode?.outputData?.durationMs === 'number' &&
          Number.isFinite(refNode.outputData.durationMs) &&
          refNode.outputData.durationMs > 0
            ? refNode.outputData.durationMs / 1000
            : Number.NaN
        const chosenDur =
          Number.isFinite(rawTrackDur) && rawTrackDur >= 0.1
            ? rawTrackDur
            : Number.isFinite(rawMatchedDur) && rawMatchedDur >= 0.1
              ? rawMatchedDur
              : Number.isFinite(rawRefDur) && rawRefDur >= 0.1
                ? rawRefDur
                : undefined
        const durationSec =
          chosenDur !== undefined ? round2(Math.max(0.1, Math.min(600, chosenDur))) : undefined
        const rawFadeIn = Number(track.fadeInSec)
        const fadeInSec =
          track.fadeInSec !== undefined && Number.isFinite(rawFadeIn) && rawFadeIn > 0
            ? round2(Math.min(5, rawFadeIn))
            : undefined
        const rawFadeOut = Number(track.fadeOutSec)
        const fadeOutSec =
          track.fadeOutSec !== undefined && Number.isFinite(rawFadeOut) && rawFadeOut > 0
            ? round2(Math.min(5, rawFadeOut))
            : undefined
        files[name] = sha
        voice.push({
          file: name,
          startSec,
          gainDb: gainToDb(typeof track.gain === 'number' ? track.gain : 1),
          ...(inSec !== undefined ? { inSec } : {}),
          ...(outSec !== undefined ? { outSec } : {}),
          ...(durationSec !== undefined ? { durationSec } : {}),
          ...(fadeInSec !== undefined ? { fadeInSec } : {}),
          ...(fadeOutSec !== undefined ? { fadeOutSec } : {}),
        })
        if (track.nodeId) {
          voiceStartByNodeId.set(track.nodeId, startSec)
          const unwrapped = traceAudioSourceNodeId(track.nodeId, nodeById, input.edges)
          if (unwrapped && !voiceStartByNodeId.has(unwrapped)) {
            voiceStartByNodeId.set(unwrapped, startSec)
          }
        }
      }
    }
  } else {
    const voiceInputs: UpstreamMediaItem[] = []
    for (const aud of input.inputs.audios) {
      const isMusic = aud.nodeKind === 'gen_music' || aud.nodeKind === 'source_music'
      if (isMusic && !music) {
        const ext = AUDIO_EXT[aud.mime ?? ''] ?? 'mp3'
        const name = `m.${ext}`
        files[name] = aud.blobSha
        music = {
          file: name,
          gainDb: -8,
          duckDb: duckingEnabled ? 12 : 0,
          fadeInSec: 0.8,
          fadeOutSec: 1.5,
        }
      } else {
        voiceInputs.push(aud)
      }
    }

    if (voiceInputs.length === 1) {
      const aud = voiceInputs[0]!
      const ext = AUDIO_EXT[aud.mime ?? ''] ?? 'mp3'
      const name = `a${voice.length}.${ext}`
      files[name] = aud.blobSha
      voice.push({ file: name, startSec: 0 })
      voiceStartByNodeId.set(aud.nodeId, 0)
      const unwrapped = traceAudioSourceNodeId(aud.nodeId, nodeById, input.edges)
      if (unwrapped && !voiceStartByNodeId.has(unwrapped)) {
        voiceStartByNodeId.set(unwrapped, 0)
      }
    } else if (voiceInputs.length > 1) {
      const alignToClips = voiceInputs.length === clips.length
      let prevEndSec = 0
      for (let k = 0; k < voiceInputs.length; k++) {
        const aud = voiceInputs[k]!
        const durSec =
          aud.durationMs !== null && Number.isFinite(aud.durationMs) && aud.durationMs > 0
            ? aud.durationMs / 1000
            : 4
        let startSec: number
        if (alignToClips) {
          const shotStart = clipStartSec[k] ?? prevEndSec
          startSec =
            k === 0
              ? round2(Math.max(0, shotStart + 0.15))
              : round2(Math.max(shotStart + 0.15, prevEndSec + 0.2))
        } else {
          startSec = k === 0 ? 0 : round2(prevEndSec + 0.25)
        }
        startSec = Math.min(600, startSec)
        const ext = AUDIO_EXT[aud.mime ?? ''] ?? 'mp3'
        const name = `a${voice.length}.${ext}`
        files[name] = aud.blobSha
        voice.push({ file: name, startSec })
        voiceStartByNodeId.set(aud.nodeId, startSec)
        const unwrapped = traceAudioSourceNodeId(aud.nodeId, nodeById, input.edges)
        if (unwrapped && !voiceStartByNodeId.has(unwrapped)) {
          voiceStartByNodeId.set(unwrapped, startSec)
        }
        prevEndSec = startSec + durSec
      }
    }
  }

  const rawRes = input.node.config.resolution ?? rawTimeline.resolution ?? '1080p'
  const resolution: ExportResolution =
    rawRes === '720p' || rawRes === 'vertical' ? rawRes : '1080p'
  const rawSubs = input.node.config.subtitles ?? rawTimeline.subtitles ?? 'burn'
  const subtitlesMode: ExportSubtitles =
    rawSubs === 'srt' || rawSubs === 'none' ? rawSubs : 'burn'
  const { width, height } = canvasFor(input.projectAspect, resolution)

  // Offset per-node proc_stt cue groups by their source audio/video start time, merge & deduplicate overlaps.
  const cueGroups =
    input.inputs.cueGroups && input.inputs.cueGroups.length > 0
      ? input.inputs.cueGroups
      : input.inputs.cues.length > 0
        ? [{ nodeId: '', cues: input.inputs.cues }]
        : []
  const mergedCues: SubtitleCue[] = []
  for (const group of cueGroups) {
    let offset = 0
    if (group.nodeId) {
      const audioEdge = input.edges.find(
        (e) => e.targetNodeId === group.nodeId && e.targetPort === 'audio',
      )
      if (audioEdge) {
        const direct = voiceStartByNodeId.get(audioEdge.sourceNodeId)
        if (direct !== undefined) {
          offset = direct
        } else {
          const unwrapped = traceAudioSourceNodeId(audioEdge.sourceNodeId, nodeById, input.edges)
          if (unwrapped !== undefined && voiceStartByNodeId.has(unwrapped)) {
            offset = voiceStartByNodeId.get(unwrapped)!
          }
        }
      } else {
        const videoEdge = input.edges.find(
          (e) => e.targetNodeId === group.nodeId && e.targetPort === 'video',
        )
        if (videoEdge) {
          const direct = clipStartByNodeId.get(videoEdge.sourceNodeId)
          if (direct !== undefined) {
            offset = direct
          } else {
            const unwrapped = traceVideoSourceNodeId(videoEdge.sourceNodeId, nodeById, input.edges)
            if (unwrapped !== undefined && clipStartByNodeId.has(unwrapped)) {
              offset = clipStartByNodeId.get(unwrapped)!
            }
          }
        }
      }
    }
    for (const c of group.cues) {
      mergedCues.push({
        startSec: round2(Math.max(0, c.startSec + offset)),
        endSec: round2(Math.max(0, c.endSec + offset)),
        text: c.text,
      })
    }
  }
  mergedCues.sort((a, b) => a.startSec - b.startSec || a.endSec - b.endSec)
  for (let i = 1; i < mergedCues.length; i++) {
    const prev = mergedCues[i - 1]!
    const cur = mergedCues[i]!
    if (cur.startSec < prev.endSec) {
      if (cur.startSec > prev.startSec + 0.05) {
        prev.endSec = cur.startSec
      } else {
        cur.startSec = prev.endSec
      }
    }
  }

  // Enforce short-phrase subtitle splitting regardless of upstream STT/caption origin.
  const phraseLimit = width < height ? 10 : 16
  const clampedCues = mergedCues
    .filter((c) => c.startSec < expectedSec && c.endSec > c.startSec)
    .flatMap((c) => phrases(c, phraseLimit))
    .filter((c) => c.startSec < expectedSec)
    .map((c) => ({
      startSec: round2(Math.max(0, c.startSec)),
      endSec: round2(Math.min(expectedSec, c.endSec)),
      text: c.text.trim(),
    }))
    .filter((c) => c.endSec > c.startSec && c.text.length > 0)
    .slice(0, 400)

  let subtitles: ComposeSpec['subtitles']
  let srt: string | null = null
  if (clampedCues.length > 0 && subtitlesMode === 'burn') {
    texts['subs.ass'] = toAss(clampedCues, width, height)
    subtitles = { file: 'subs.ass', burn: true }
  } else if (clampedCues.length > 0 && subtitlesMode === 'srt') {
    srt = toSrt(clampedCues)
  }

  const keepVideoAudio = input.node.config.keepVideoAudio === true
  const rawGainVal = input.node.config.clipAudioGainDb
  const rawClipAudioGain =
    rawGainVal === undefined || rawGainVal === null || rawGainVal === ''
      ? Number.NaN
      : Number(rawGainVal)
  const clipAudioGainDb = keepVideoAudio
    ? Number.isFinite(rawClipAudioGain)
      ? round2(Math.max(-30, Math.min(0, rawClipAudioGain)))
      : -18
    : undefined

  const spec: ComposeSpec = {
    width,
    height,
    fps: 24,
    clips,
    transitions: specTransitions,
    ...(grade !== 'none' ? { grade } : {}),
    ...(subtitles ? { subtitles } : {}),
    ...(voice.length > 0 ? { voice } : {}),
    ...(music ? { music } : {}),
    loudness: { targetLufs: -16 },
  }

  const takeId = await createNodeTakeAndReserve(deps, task, {
    ownerKind: 'final',
    nodeId: input.node.id,
    runId: input.runId,
    provider: 'compose',
    model: 'ffmpeg',
    op: 'compose',
    request: {
      resolution,
      subtitles: subtitlesMode,
      clipCount: clips.length,
      grade,
      seamTrimSec,
      transition: transitionMode,
      keepVideoAudio,
    },
    prompt: null,
    estCredits: 0n,
  })

  await reportNodeProgress(deps.pool, task.projectId, input.node.id, input.runId, 50, '正在 FFmpeg 多轨合成成片...')

  const jobId = `wfc-${task.id}-e${task.epoch}`
  const qaJob = `wfq-${task.id}-e${task.epoch}`
  try {
    const { inDir } = await runner.prepare(jobId)
    for (const [name, sha] of Object.entries(files)) {
      const f = await openBlobWithCatalogFallback(deps, input.userId, sha)
      await copyFile(f.path, join(inDir, name))
    }
    for (const [name, content] of Object.entries(texts)) {
      await writeFile(join(inDir, name), content)
    }
    if (keepVideoAudio) {
      for (let i = 0; i < clips.length; i++) {
        const clip = clips[i]!
        const known = clipKnownHasAudio[i]
        if (typeof known === 'boolean') {
          if (known) clip.hasAudio = true
          continue
        }
        try {
          const probed = await runner.run(jobId, { op: 'probe', file: clip.file }, signal)
          const streams = Array.isArray(
            (probed.stdoutJson as { streams?: unknown } | undefined)?.streams,
          )
            ? (probed.stdoutJson as { streams: Array<{ codec_type?: unknown }> }).streams
            : []
          if (streams.some((s) => s?.codec_type === 'audio')) {
            clip.hasAudio = true
          }
        } catch (err) {
          if (
            signal.aborted ||
            err instanceof LeaseLostError ||
            (err instanceof Error && err.name === 'AbortError')
          ) {
            throw err
          }
        }
      }
      if (clips.some((c) => c.hasAudio === true) && clipAudioGainDb !== undefined) {
        spec.clipAudioGainDb = clipAudioGainDb
      }
    }
    const out = await runner.run(jobId, { op: 'compose', spec }, signal)
    const film = out.outputs.find((o) => o.name === 'final.mp4')
    if (!film) {
      throw new MediaProviderError('COMPOSE_OUTPUT', false, '合成沙箱未输出 final.mp4')
    }
    const probeDir = await runner.prepare(qaJob)
    await copyFile(film.path, join(probeDir.inDir, 'final.mp4'))
    const probe = await runner.run(qaJob, { op: 'probe', file: 'final.mp4' }, signal)
    const qa = finalQa(probe.stdoutJson, expectedSec)
    const size = (await stat(film.path)).size
    const finalStored = await deps.blobs.put({
      userId: input.userId,
      mime: 'video/mp4',
      maxBytes: size,
      source: createReadStream(film.path),
      ref: { kind: 'final', id: takeId },
    })
    let srtSha: string | null = null
    if (srt) {
      const buf = Buffer.from(srt, 'utf8')
      srtSha = (
        await deps.blobs.put({
          userId: input.userId,
          mime: 'application/x-subrip',
          maxBytes: buf.length,
          source: buf,
          ref: { kind: 'final', id: takeId },
        })
      ).sha
    }
    return {
      activeTakeId: takeId,
      takeId,
      blobSha: finalStored.sha,
      costCredits: 0n,
      model: 'ffmpeg',
      takeMeta: {
        workflowNodeId: input.node.id,
        runId: input.runId,
        variant: { resolution, subtitles: subtitlesMode },
        variantKey: variantKey({ resolution, subtitles: subtitlesMode }),
        resolution,
        subtitles: subtitlesMode,
        srtSha,
        qa,
        durationMs: Math.round(expectedSec * 1000),
      },
      outputData: {
        mediaKind: 'video',
        blobSha: finalStored.sha,
        mime: 'video/mp4',
        takeId,
        srtSha,
        qa,
        resolution,
        subtitles: subtitlesMode,
        grade,
        seamTrimSec,
        transition: transitionMode,
        keepVideoAudio,
        durationMs: Math.round(expectedSec * 1000),
      },
    }
  } finally {
    await runner.cleanup(jobId).catch(() => {
      /* ignore cleanup error */
    })
    await runner.cleanup(qaJob).catch(() => {
      /* ignore cleanup error */
    })
  }
}

function parseFpsRatio(raw: unknown): number | null {
  if (typeof raw !== 'string') return null
  const parts = raw.split('/')
  if (parts.length === 2) {
    const n = Number(parts[0])
    const d = Number(parts[1])
    if (Number.isFinite(n) && Number.isFinite(d) && n > 0 && d > 0) return n / d
    return null
  }
  const n = Number(raw)
  return Number.isFinite(n) && n > 0 ? n : null
}

function probeVideoTiming(stdoutJson: unknown): { durationSec: number | null; frameDurSec: number } {
  if (!stdoutJson || typeof stdoutJson !== 'object') return { durationSec: null, frameDurSec: 0.05 }
  const obj = stdoutJson as {
    format?: { duration?: unknown }
    streams?: Array<{
      codec_type?: unknown
      duration?: unknown
      avg_frame_rate?: unknown
      r_frame_rate?: unknown
    }>
  }
  const streams = obj.streams ?? []
  const videoStream = streams.find((s) => s?.codec_type === 'video')
  const fps = parseFpsRatio(videoStream?.avg_frame_rate) ?? parseFpsRatio(videoStream?.r_frame_rate)
  const frameDurSec = fps ? Math.max(0.01, Math.min(0.25, 1 / fps)) : 0.05

  // Prefer the video stream's own duration over format.duration: AAC audio padding often extends
  // format.duration past the last video frame PTS, causing fast `-ss` near EOF to emit 0 frames.
  const vidDur = Number(videoStream?.duration)
  if (Number.isFinite(vidDur) && vidDur > 0) return { durationSec: vidDur, frameDurSec }

  const fmtDur = Number(obj.format?.duration)
  if (Number.isFinite(fmtDur) && fmtDur > 0) return { durationSec: fmtDur, frameDurSec }

  for (const s of streams) {
    const sd = Number(s?.duration)
    if (Number.isFinite(sd) && sd > 0) return { durationSec: sd, frameDurSec }
  }
  return { durationSec: null, frameDurSec }
}

async function runExtractFrameNode(
  deps: ExecuteDeps,
  task: StudioTask,
  signal: AbortSignal,
  input: {
    node: WorkflowNode
    runId: string
    userId: bigint
    inputs: CollectedInputs
  },
): Promise<NodeExecutionOutcome> {
  const video = input.inputs.videos[0]
  if (!video) {
    throw new MediaProviderError('INVALID_INPUT', false, '请先连接上游视频节点再提取画面帧')
  }
  const runner = deps.compose
  if (!runner?.configured()) {
    throw new MediaProviderError(
      'STUDIO_COMPOSE_OFF',
      false,
      '视频抽帧沙箱（FFmpeg）未配置，暂无法提取视频帧',
    )
  }
  const rawPos = str(input.node.config.position)
  const position: 'last' | 'first' | 'middle' | 'timestamp' =
    rawPos === 'first' || rawPos === 'middle' || rawPos === 'timestamp' ? rawPos : 'last'

  const jobId = `wff-${task.id}-e${task.epoch}`
  await reportNodeProgress(deps.pool, task.projectId, input.node.id, input.runId, 35, '正在从视频提取画面帧...')
  try {
    const { inDir } = await runner.prepare(jobId)
    const f = await openBlobWithCatalogFallback(deps, input.userId, video.blobSha)
    await copyFile(f.path, join(inDir, 'clip.mp4'))

    let durSec = video.durationMs && video.durationMs > 0 ? video.durationMs / 1000 : 5
    let frameDurSec = 0.05
    if (position === 'last' || position === 'middle' || position === 'timestamp') {
      const timing = await runner
        .run(jobId, { op: 'probe', file: 'clip.mp4' }, signal)
        .then((r) => probeVideoTiming(r.stdoutJson))
        .catch(() => ({ durationSec: null, frameDurSec: 0.05 }))
      if (timing.durationSec !== null) durSec = timing.durationSec
      frameDurSec = timing.frameDurSec
    }
    const safeTailGuard = Math.max(0.05, round2(frameDurSec * 1.25))
    const maxTime = Math.max(0, round2(durSec - safeTailGuard))
    let targetSec = 0
    if (position === 'first') {
      targetSec = 0
    } else if (position === 'middle') {
      targetSec = round2(Math.max(0, durSec / 2))
    } else if (position === 'timestamp') {
      const reqSec = Number(input.node.config.timeSec)
      targetSec = round2(Math.max(0, Math.min(maxTime, Number.isFinite(reqSec) ? reqSec : 0)))
    } else {
      const rawOffset =
        input.node.config.offsetSec === undefined ? 0.08 : Number(input.node.config.offsetSec)
      const offsetSec = Math.max(
        0,
        Math.min(maxTime, Number.isFinite(rawOffset) ? rawOffset : 0.08),
      )
      targetSec = round2(Math.max(0, Math.min(maxTime, durSec - Math.max(safeTailGuard, offsetSec))))
    }

    const candidates: number[] = [targetSec]
    if (targetSec > 0) {
      for (const step of [0.15, 0.45]) {
        const next = round2(Math.max(0, targetSec - step))
        if (!candidates.includes(next)) candidates.push(next)
      }
      if (!candidates.includes(0)) candidates.push(0)
    }

    let frame: { name: string; path: string } | undefined
    let extractedSec = targetSec
    let lastErr: unknown = null
    for (const attemptSec of candidates) {
      try {
        const out = await runner.run(
          jobId,
          { op: 'frames', file: 'clip.mp4', times: [attemptSec] },
          signal,
        )
        const found = out.outputs.find((o) => o.name === 'frame-0.png')
        if (found) {
          frame = found
          extractedSec = attemptSec
          break
        }
        lastErr = new MediaProviderError('COMPOSE_OUTPUT', true, '视频抽帧未生成 frame-0.png')
      } catch (err) {
        const code = (err as { code?: unknown } | null)?.code
        if (code !== 'COMPOSE_OUTPUT' || attemptSec === candidates[candidates.length - 1]) {
          throw err
        }
        lastErr = err
      }
    }
    if (!frame) {
      if (lastErr instanceof Error) throw lastErr
      throw new MediaProviderError('COMPOSE_OUTPUT', true, '视频抽帧未生成 frame-0.png')
    }
    targetSec = extractedSec
    const bytes = await readFile(frame.path)
    const takeId = await createNodeTakeAndReserve(deps, task, {
      ownerKind: 'bible',
      nodeId: input.node.id,
      runId: input.runId,
      provider: 'compose',
      model: 'ffmpeg',
      op: 'video.extract_frame',
      request: { position, timeSec: targetSec },
      prompt: null,
      estCredits: 0n,
    })
    const stored = await deps.blobs.put({
      userId: input.userId,
      mime: 'image/png',
      maxBytes: bytes.length,
      source: bytes,
      ref: { kind: 'take', id: takeId },
    })
    return {
      activeTakeId: takeId,
      takeId,
      blobSha: stored.sha,
      costCredits: 0n,
      model: 'ffmpeg',
      takeMeta: {
        workflowNodeId: input.node.id,
        runId: input.runId,
        position,
        timeSec: targetSec,
      },
      outputData: {
        mediaKind: 'image',
        blobSha: stored.sha,
        mime: 'image/png',
        timeSec: targetSec,
        position,
        takeId,
      },
    }
  } finally {
    await runner.cleanup(jobId).catch(() => {
      /* ignore cleanup error */
    })
  }
}

async function runLocalUpscaleNode(
  deps: ExecuteDeps,
  task: StudioTask,
  signal: AbortSignal,
  input: {
    node: WorkflowNode
    runId: string
    userId: bigint
    media: UpstreamMediaItem
    mediaKind: 'video' | 'image'
    scale: '1080p' | '4k'
    fallbackReason?: string
  },
): Promise<NodeExecutionOutcome> {
  const runner = deps.compose
  if (!runner?.configured()) {
    throw new MediaProviderError(
      'STUDIO_PROVIDER_UNCONFIGURED',
      false,
      '画质超分服务未配置（需要开通 Google Flow 超分或本地 FFmpeg 合成沙箱）',
    )
  }
  const width = input.scale === '4k' ? 3840 : 1920
  const height = input.scale === '4k' ? 2160 : 1080
  const takeId = await createNodeTakeAndReserve(deps, task, {
    ownerKind: 'bible',
    nodeId: input.node.id,
    runId: input.runId,
    provider: 'compose',
    model: 'ffmpeg-upscale',
    op: input.mediaKind === 'video' ? 'video.upscale' : 'image.upscale',
    request: { scale: input.scale, mediaKind: input.mediaKind, engine: 'ffmpeg' },
    prompt: null,
    estCredits: 0n,
  })
  await reportNodeProgress(
    deps.pool,
    task.projectId,
    input.node.id,
    input.runId,
    45,
    `正在本地 FFmpeg 沙箱执行 ${input.scale.toUpperCase()} 画质超分...`,
  )
  const jobId = `wfu-${task.id}-e${task.epoch}`
  try {
    const { inDir } = await runner.prepare(jobId)
    const f = await openBlobWithCatalogFallback(deps, input.userId, input.media.blobSha)
    const inName =
      input.mediaKind === 'video' ? 'in.mp4' : `in.${IMAGE_EXT[f.mime] ?? 'png'}`
    await copyFile(f.path, join(inDir, inName))
    const out = await runner.run(
      jobId,
      { op: 'upscale', file: inName, mediaKind: input.mediaKind, width, height },
      signal,
    )
    const outName = input.mediaKind === 'video' ? 'upscaled.mp4' : 'upscaled.png'
    const outMime = input.mediaKind === 'video' ? 'video/mp4' : 'image/png'
    const resultFile = out.outputs.find((o) => o.name === outName)
    if (!resultFile) {
      throw new MediaProviderError('COMPOSE_OUTPUT', false, `本地超分沙箱未输出 ${outName}`)
    }
    const size = (await stat(resultFile.path)).size
    const stored = await deps.blobs.put({
      userId: input.userId,
      mime: outMime,
      maxBytes: size,
      source: createReadStream(resultFile.path),
      ref: { kind: 'take', id: takeId },
    })
    return {
      activeTakeId: takeId,
      takeId,
      blobSha: stored.sha,
      costCredits: 0n,
      model: 'ffmpeg-upscale',
      takeMeta: {
        workflowNodeId: input.node.id,
        runId: input.runId,
        scale: input.scale,
        engine: 'ffmpeg',
        ...(input.fallbackReason ? { fallbackReason: input.fallbackReason } : {}),
        ...(input.media.durationMs ? { durationMs: input.media.durationMs } : {}),
      },
      outputData: {
        mediaKind: input.mediaKind,
        blobSha: stored.sha,
        mime: outMime,
        takeId,
        provider: 'compose',
        scale: input.scale,
        width,
        height,
        engine: 'ffmpeg',
        ...(input.fallbackReason ? { fallbackReason: input.fallbackReason } : {}),
        ...(input.media.durationMs ? { durationMs: input.media.durationMs } : {}),
      },
    }
  } finally {
    await runner.cleanup(jobId).catch(() => {
      /* ignore cleanup error */
    })
  }
}

async function dispatchWorkflowNode(
  deps: ExecuteDeps,
  task: StudioTask,
  signal: AbortSignal,
  ctx: {
    node: WorkflowNode
    runId: string
    userId: bigint
    uid: string
    projectAspect: '16:9' | '9:16' | '1:1'
    projectSettings: Record<string, unknown>
    nodes: readonly WorkflowNode[]
    edges: readonly WorkflowEdge[]
    inputs: CollectedInputs
  },
): Promise<NodeExecutionOutcome> {
  const { node, runId, userId, uid, projectAspect, projectSettings, inputs } = ctx

  if (IMMEDIATE_KINDS.has(node.kind)) {
    const stateById = new Map(ctx.nodes.map((n) => [n.id, n]))
    const resolved = await resolveImmediatePayload(
      deps.pool,
      task.projectId,
      uid,
      node,
      ctx.edges,
      stateById,
    )
    return {
      activeTakeId: resolved.activeTakeId,
      outputData: resolved.outputData,
      costCredits: 0n,
      progressLabel: '已完成',
    }
  }

  if (node.kind === 'gen_image') {
    const prompt = [inputs.text, str(node.config.prompt)].filter(Boolean).join('\n').trim()
    if (!prompt) {
      throw new MediaProviderError('INVALID_INPUT', false, '请填写生图提示词或连接上游提示词节点')
    }
    if (inputs.byPort.get('image')?.some(item => !item.media) ||
        (!inputs.images.length && (node.config.mode === 'i2i' || node.config.mode === 'edit'))) {
      throw new MediaProviderError('INVALID_INPUT', false, '参考图未就绪，无法执行图生图或编辑')
    }
    const op = inputs.images.length ? 'image.edit' : 'image.generate'
    const picked = selectWorkflowProvider(deps.providers, { id: uid }, op, projectSettings, node.config)
    if (!picked) {
      throw new MediaProviderError(
        'STUDIO_PROVIDER_UNCONFIGURED',
        false,
        '当前没有可用的图像生成模型通道，请先配置或切换图像服务',
      )
    }
    const rawAspect = str(node.config.aspect)
    const isFlowImageAspect = rawAspect === '4:3' || rawAspect === '3:4'
    const aspect = toAspect(node.config.aspect, projectAspect)
    const maxRefs =
      picked.provider.id === gptImageAdapter.adapter ||
      picked.provider.adapter === gptImageAdapter.adapter
        ? MAX_REFERENCE_IMAGES
        : picked.provider.models().find(m => m.id === picked.model)?.maxSources ?? 6
    if (inputs.images.length > maxRefs) {
      throw new MediaProviderError('INVALID_INPUT', false, '参考图过多，当前模型最多支持 ' + maxRefs + ' 张')
    }
    const mediaInputs: MediaInput[] = inputs.images.map((img, index) => ({
      role: node.config.mode === 'edit' && index === 0 ? 'source' : 'reference',
      blobSha: img.blobSha,
    }))
    const req: MediaRequest = {
      op,
      ...(picked.model ? { model: picked.model } : {}),
      prompt,
      aspect,
      ...(isFlowImageAspect && studioFlowChannel(picked.provider.adapter)?.kind === 'image'
        ? { flow: { mode: op === 'image.edit' ? 'i2i' : 't2i', aspect: rawAspect } }
        : {}),
      ...(mediaInputs.length > 0 ? { inputs: mediaInputs } : {}),
    }
    return runProviderMediaNode(deps, task, signal, {
      node,
      runId,
      userId,
      provider: picked.provider,
      req,
      mediaKind: 'image',
      progressLabel: `正在调用 ${picked.provider.label} 生成图像...`,
      extraOutput: { aspect: isFlowImageAspect ? rawAspect : aspect, prompt },
    })
  }

  if (node.kind === 'gen_video') {
    const rawPrompt = [inputs.text, str(node.config.prompt)].filter(Boolean).join('\n').trim()
    const aspect = toAspect(node.config.aspect, projectAspect)
    const wantExtend =
      inputs.videos.length > 0 &&
      (node.config.mode === 'extend' || Boolean(inputs.videos[0]?.resumeSnapshotId))

    let op: MediaOp
    let resumeSnapshotId: string | undefined

    if ((!inputs.firstFrame && (inputs.lastFrame || inputs.byPort.has('image'))) ||
        (!inputs.firstFrame && !inputs.refImages.length && (node.config.mode === 'i2v' || node.config.mode === 'r2v')) ||
        inputs.byPort.get('image_ref')?.some(item => !item.media) ||
        (inputs.byPort.has('image_end') && !inputs.lastFrame) ||
        (!wantExtend && node.config.mode === 'extend')) {
      throw new MediaProviderError('INVALID_INPUT', false, '上游视频、首尾帧或参考图未就绪，请核对连线')
    }
    if (wantExtend) {
      op = 'video.extend'
      resumeSnapshotId = inputs.videos[0]!.resumeSnapshotId
    } else if (inputs.firstFrame || inputs.refImages.length > 0) {
      op = 'video.from_image'
    } else {
      op = 'video.from_text'
    }

    const prompt = rawPrompt || (op === 'video.from_image' ? '自然流畅的电影运镜' : '')
    if (!prompt && op === 'video.from_text') {
      throw new MediaProviderError('INVALID_INPUT', false, '请填写视频动作提示词或连接首帧图片')
    }

    const picked = selectWorkflowProvider(deps.providers, { id: uid }, op, projectSettings, node.config)
    if (!picked) {
      throw new MediaProviderError(
        'STUDIO_PROVIDER_UNCONFIGURED',
        false,
        `当前没有可用的视频生成模型通道（${op}），请检查配置或切换模型`,
      )
    }
    const modelSpec = picked.provider
      .models()
      .find((m) => (picked.model ? m.id === picked.model : m.isDefault))
    const maxSources = modelSpec?.maxSources ?? (modelSpec?.pricing?.mode === 'quote' ? 3 : 6)

    const mediaInputs: MediaInput[] = []
    if (wantExtend) {
      mediaInputs.push({ role: 'source', blobSha: inputs.videos[0]!.blobSha })
    } else if (op === 'video.from_image') {
      if (inputs.firstFrame) {
        mediaInputs.push({ role: 'first_frame', blobSha: inputs.firstFrame.blobSha })
      }
      if (inputs.lastFrame && mediaInputs.length < maxSources) {
        mediaInputs.push({ role: 'last_frame', blobSha: inputs.lastFrame.blobSha })
      }
      for (const ref of inputs.refImages) {
        if (mediaInputs.length >= maxSources) break
        mediaInputs.push({ role: 'reference', blobSha: ref.blobSha })
      }
    }
    const durationSec = clipDuration(node.config.durationSec, modelSpec, !!inputs.lastFrame)

    const req: MediaRequest = {
      op,
      ...(picked.model ? { model: picked.model } : {}),
      ...(prompt ? { prompt } : {}),
      aspect,
      durationSec,
      ...(mediaInputs.length > 0 ? { inputs: mediaInputs } : {}),
      ...(resumeSnapshotId ? { resumeSnapshotId } : {}),
    }
    return runProviderMediaNode(deps, task, signal, {
      node,
      runId,
      userId,
      provider: picked.provider,
      req,
      mediaKind: 'video',
      progressLabel: `正在调用 ${picked.provider.label} 生成视频...`,
      extraOutput: { aspect, durationSec, prompt },
    })
  }

  if (usesSound(node)) {
    await deps.creative?.prepareSound?.(uid)
    const job = soundNodeJob(node, inputs.text, uid, deps.creative)
    const op = job.kind === 'voice' ? 'voice.tts' : job.kind === 'music' ? 'music.generate' : 'audio.sfx'
    return runCreativeNode(deps, task, signal, {
      node, runId, userId, uid, job, op, mediaKind: 'audio',
      progressLabel: '正在使用 OpenAI Sound 生成音频…',
      extraOutput: { channel: 'sound', engine: 'OpenAI Sound', ...(job.kind === 'voice' ? { text: job.prompt } : {}) },
    })
  }

  if (node.kind === 'gen_tts') {
    const text = [inputs.text, str(node.config.text)].filter(Boolean).join('\n').trim()
    if (!text) {
      throw new MediaProviderError('INVALID_INPUT', false, '请填写配音台词或连接上游文本节点')
    }
    const channel = (str(node.config.channel) || 'minimax').toLowerCase()
    const preferCreative = channel === 'gemini' || channel === 'openai' || channel === 'edge'

    if (preferCreative) {
      const cap = deps.creative?.allowed(uid) ? deps.creative.capabilities(uid) : null
      const voiceRaw = str(node.config.voice) || str(node.config.voiceId)
      const style = str(node.config.emotion) || str(node.config.style) || undefined
      if (channel === 'edge') {
        if (!cap?.edge) {
          throw new MediaProviderError(
            'STUDIO_PROVIDER_UNCONFIGURED',
            false,
            '当前实例未开通 Edge TTS 配音通道（未自动降级到付费通道）',
          )
        }
        const voice = (EDGE_VOICES as readonly string[]).includes(voiceRaw)
          ? (voiceRaw as (typeof EDGE_VOICES)[number])
          : 'zh-CN-XiaoxiaoNeural'
        return runCreativeNode(deps, task, signal, {
          node,
          runId,
          userId,
          uid,
          job: { kind: 'edge', prompt: text.slice(0, 2000), voice },
          sharedAudio: Boolean(cap.sharedEdge),
          op: 'voice.tts',
          mediaKind: 'audio',
          progressLabel: '正在调用 Edge TTS 生成配音...',
        })
      }
      if (channel === 'openai') {
        if (!(cap?.sharedAudio && cap.openaiReady)) {
          throw new MediaProviderError(
            'STUDIO_PROVIDER_UNCONFIGURED',
            false,
            '当前实例未开通 OpenAI TTS 配音通道（未自动降级到付费通道）',
          )
        }
        const voice = (OPENAI_VOICES as readonly string[]).includes(voiceRaw)
          ? (voiceRaw as (typeof OPENAI_VOICES)[number])
          : 'nova'
        return runCreativeNode(deps, task, signal, {
          node,
          runId,
          userId,
          uid,
          job: {
            kind: 'voice',
            channel: 'openai',
            prompt: text.slice(0, 3200),
            voice,
            ...(style ? { style } : {}),
          },
          sharedAudio: true,
          op: 'voice.tts',
          mediaKind: 'audio',
          progressLabel: '正在调用 OpenAI TTS 生成配音...',
        })
      }
      if (!cap || !((cap.sharedAudio && cap.audioReady) || cap.engine)) {
        throw new MediaProviderError(
          'STUDIO_PROVIDER_UNCONFIGURED',
          false,
          '当前实例未开通 Gemini TTS 配音通道（未自动降级到付费通道）',
        )
      }
      const voice = (GEMINI_VOICES as readonly string[]).includes(voiceRaw)
        ? (voiceRaw as (typeof GEMINI_VOICES)[number])
        : 'Kore'
      return runCreativeNode(deps, task, signal, {
        node,
        runId,
        userId,
        uid,
        job: {
          kind: 'voice',
          prompt: text.slice(0, 3200),
          voice,
          ...(style ? { style } : {}),
        },
        sharedAudio: Boolean(cap.sharedAudio),
        op: 'voice.tts',
        mediaKind: 'audio',
        progressLabel: '正在调用 Gemini TTS 生成配音...',
      })
    }

    const picked = selectWorkflowProvider(
      deps.providers,
      { id: uid },
      'voice.tts',
      projectSettings,
      node.config,
    )
    if (!picked) {
      throw new MediaProviderError(
        'STUDIO_PROVIDER_UNCONFIGURED',
        false,
        '当前未配置可用的 AI 配音服务（MiniMax / Gemini / OpenAI / Edge TTS）',
      )
    }
    let voiceId = str(node.config.voiceId) || str(node.config.voice)
    if (!voiceId) {
      const voices = await deps.systemVoices().catch(() => [])
      voiceId = voices[0]?.voiceId ?? 'male-qn-qingse'
    }
    const req: MediaRequest = {
      op: 'voice.tts',
      ...(picked.model ? { model: picked.model } : {}),
      text,
      voiceId,
    }
    return runProviderMediaNode(deps, task, signal, {
      node,
      runId,
      userId,
      provider: picked.provider,
      req,
      mediaKind: 'audio',
      progressLabel: `正在调用 ${picked.provider.label} 合成配音...`,
      extraOutput: { text, voiceId },
    })
  }

  if (node.kind === 'gen_music') {
    const prompt = [inputs.text, str(node.config.prompt), str(node.config.style)]
      .filter(Boolean)
      .join('，')
      .trim()
    const trackId = str(node.config.trackId)
    if (trackId) {
      const picked = selectWorkflowProvider(
        deps.providers,
        { id: uid },
        'music.fetch',
        projectSettings,
        { provider: str(node.config.providerId) || STUDIO_MUSIC_SOURCES.catalog.id },
      )
      if (picked) {
        return runProviderMediaNode(deps, task, signal, {
          node,
          runId,
          userId,
          provider: picked.provider,
          req: { op: 'music.fetch', trackId },
          mediaKind: 'audio',
          progressLabel: '正在从曲库提取配乐...',
        })
      }
    }
    if (!prompt) {
      throw new MediaProviderError('INVALID_INPUT', false, '请填写配乐风格描述或连接上游提示词节点')
    }
    const cap = deps.creative?.allowed(uid) ? deps.creative.capabilities(uid) : null
    const rawChannel = str(node.config.channel)
    const channel: 'flow-music' | 'api' | undefined =
      rawChannel === 'flow-music' || rawChannel === 'api'
        ? rawChannel
        : cap?.subscriptionMusic && cap.sharedAudio
          ? 'flow-music'
          : cap?.sharedAudio && (cap.apiMusicReady ?? cap.audioReady)
            ? 'api'
            : undefined
    const ready =
      cap &&
      ((channel === 'flow-music' && cap.subscriptionMusic && cap.sharedAudio) ||
        (channel === 'api' && cap.sharedAudio && (cap.apiMusicReady ?? cap.audioReady)) ||
        (!channel && cap.engine))
    if (!ready) {
      throw new MediaProviderError(
        'STUDIO_PROVIDER_UNCONFIGURED',
        false,
        'AI 原创配乐通道未配置，可改用「曲库 / 原曲素材」节点选取背景音乐',
      )
    }
    const bpmNum = Number(node.config.bpm)
    const bpm = Number.isFinite(bpmNum) ? Math.max(40, Math.min(220, Math.round(bpmNum))) : undefined
    const instrumental = node.config.instrumental !== false
    const lyrics = !instrumental ? str(node.config.lyrics) || undefined : undefined
    return runCreativeNode(deps, task, signal, {
      node,
      runId,
      userId,
      uid,
      job: {
        kind: 'music',
        ...(channel ? { channel } : {}),
        prompt: prompt.slice(0, 2000),
        instrumental,
        ...(bpm ? { bpm } : {}),
        ...(lyrics ? { lyrics } : {}),
      },
      sharedAudio: Boolean(cap.sharedAudio),
      op: 'music.generate',
      mediaKind: 'audio',
      progressLabel: '正在生成 AI 原创配乐...',
    })
  }

  if (node.kind === 'gen_sfx') {
    const cap = deps.creative?.allowed(uid) ? deps.creative.capabilities(uid) : null
    const seconds = Math.max(1, Math.min(15, Math.round(Number(node.config.seconds) || 5)))
    const mode = str(node.config.mode)
    if (mode === 'ambient') {
      const soundRaw = str(node.config.sound)
      const sound = (AMBIENT_SOUNDS as readonly string[]).includes(soundRaw)
        ? (soundRaw as (typeof AMBIENT_SOUNDS)[number])
        : 'rain'
      if (cap && !cap.audioOnly) {
        return runCreativeNode(deps, task, signal, {
          node,
          runId,
          userId,
          uid,
          job: { kind: 'ambient', sound, seconds },
          op: 'audio.sfx',
          mediaKind: 'audio',
          progressLabel: '正在合成环境音...',
        })
      }
      await reportNodeProgress(deps.pool, task.projectId, node.id, runId, 45, '正在本地合成免费环境音...')
      const synth = audioOutput(localSound({ kind: 'ambient', sound, seconds }))
      const bytes = synth.bytes!
      const takeId = await createNodeTakeAndReserve(deps, task, {
        ownerKind: 'bible',
        nodeId: node.id,
        runId,
        provider: 'studio-creative',
        model: 'ambient',
        op: 'audio.sfx',
        request: { kind: 'ambient', sound, seconds },
        prompt: null,
        estCredits: 0n,
      })
      const stored = await deps.blobs.put({
        userId,
        mime: synth.mime,
        maxBytes: bytes.length,
        source: bytes,
        ref: { kind: 'take', id: takeId },
      })
      return {
        activeTakeId: takeId,
        takeId,
        blobSha: stored.sha,
        costCredits: 0n,
        model: 'ambient',
        takeMeta: {
          workflowNodeId: node.id,
          runId,
          ...(synth.durationMs ? { durationMs: synth.durationMs } : {}),
        },
        outputData: {
          mediaKind: 'audio',
          blobSha: stored.sha,
          mime: synth.mime,
          takeId,
          provider: 'studio-creative',
          ...(synth.durationMs ? { durationMs: synth.durationMs } : {}),
        },
      }
    }
    const prompt = [inputs.text, str(node.config.prompt)].filter(Boolean).join('，').trim()
    if (!prompt) {
      throw new MediaProviderError('INVALID_INPUT', false, '请填写音效描述或连接上游提示词节点')
    }
    if (!cap?.sfx) {
      throw new MediaProviderError(
        'STUDIO_PROVIDER_UNCONFIGURED',
        false,
        'AI 音效服务未配置（需要开通 ElevenLabs SFX 或改用环境音模式）',
      )
    }
    return runCreativeNode(deps, task, signal, {
      node,
      runId,
      userId,
      uid,
      job: { kind: 'sfx', prompt: prompt.slice(0, 400), seconds },
      op: 'audio.sfx',
      mediaKind: 'audio',
      progressLabel: '正在生成 AI 音效...',
    })
  }

  if (node.kind === 'proc_upscale') {
    const video = inputs.videos[0]
    const image = inputs.images[0]
    const media = video ?? image
    if (!media) {
      throw new MediaProviderError('INVALID_INPUT', false, '请先连接上游视频或图片节点再执行超分')
    }
    const mediaKind: 'video' | 'image' = video ? 'video' : 'image'
    const scale = node.config.scale === '4k' ? '4k' : '1080p'
    const cap = deps.creative?.allowed(uid) ? deps.creative.capabilities(uid) : null
    if (cap?.upscale && media.flowJob) {
      try {
        return await runCreativeNode(deps, task, signal, {
          node,
          runId,
          userId,
          uid,
          job: { kind: 'upscale', sourceId: media.takeId ?? media.nodeId, scale },
          source: { flowJob: media.flowJob, durationMs: media.durationMs ?? undefined },
          op: video ? 'video.upscale' : 'image.upscale',
          mediaKind,
          extraOutput: { engine: 'flow', scale },
          progressLabel: `正在调用 Google Flow AI 执行 ${scale.toUpperCase()} 超分...`,
        })
      } catch (err) {
        const fallbackReason = !signal.aborted ? flowUpscaleFallbackCode(err) : null
        if (fallbackReason && deps.compose?.configured()) {
          await releaseFailedCreativeAttempt(deps, task, fallbackReason)
          return runLocalUpscaleNode(deps, task, signal, {
            node,
            runId,
            userId,
            media,
            mediaKind,
            scale,
            fallbackReason,
          })
        }
        throw err
      }
    }
    return runLocalUpscaleNode(deps, task, signal, {
      node,
      runId,
      userId,
      media,
      mediaKind,
      scale,
    })
  }

  if (node.kind === 'proc_extract_frame') {
    return runExtractFrameNode(deps, task, signal, {
      node,
      runId,
      userId,
      inputs,
    })
  }

  if (node.kind === 'proc_stt') {
    const media = inputs.audios[0] ?? inputs.videos[0]
    if (!media) {
      throw new MediaProviderError('INVALID_INPUT', false, '请先连接上游音频或视频节点再提取字幕')
    }
    const cap = deps.creative?.allowed(uid) ? deps.creative.capabilities(uid) : null
    // P0-4: captions runs on privateRunner (requires cap.engine and !cap.audioOnly, sharedAudio: false).
    if (!cap || !cap.engine || cap.audioOnly) {
      throw new MediaProviderError(
        'STUDIO_PROVIDER_UNCONFIGURED',
        false,
        '字幕识别服务（STT）未配置或当前账号未开通私有识别引擎',
      )
    }
    const f = await openBlobWithCatalogFallback(deps, userId, media.blobSha)
    const bytes = await readFile(f.path)
    const durationMs = media.durationMs ?? audioDurationMs(f.mime, bytes) ?? 5000
    return runCreativeNode(deps, task, signal, {
      node,
      runId,
      userId,
      uid,
      job: { kind: 'captions', sourceId: media.takeId ?? media.nodeId },
      source: { bytes, mime: f.mime, durationMs },
      sharedAudio: false,
      op: 'audio.stt',
      mediaKind: 'cues',
      progressLabel: '正在识别口播时间轴与字幕...',
      passthroughTakeId: media.takeId,
    })
  }

  if (node.kind === 'qa_inspect') {
    return runQaInspectNode(deps, task, signal, {
      node,
      runId,
      userId,
      projectSettings,
      inputs,
    })
  }

  return runComposeCutNode(deps, task, signal, {
    node,
    runId,
    userId,
    projectAspect,
    projectSettings,
    nodes: ctx.nodes,
    edges: ctx.edges,
    inputs,
  })
}

async function triggerNextWave(
  c: PoolClient,
  deps: ExecuteDeps,
  projectId: string,
  userId: string,
  projectSettings: Record<string, unknown>,
  runId: string,
  cascadeIds: readonly string[],
): Promise<string[]> {
  if (cascadeIds.length === 0) return []
  const [nodesRes, edgesRes] = await Promise.all([
    c.query<NodeDbRow>('SELECT * FROM studio_workflow_nodes WHERE project_id = $1', [projectId]),
    c.query<EdgeDbRow>('SELECT * FROM studio_workflow_edges WHERE project_id = $1', [projectId]),
  ])
  const nodeById = new Map(nodesRes.rows.map((r) => [r.id, mapNodeRow(r)]))
  const edges = edgesRes.rows.map(mapEdgeRow)
  const cascadeSet = new Set(cascadeIds)
  const triggered: string[] = []

  for (const candId of cascadeIds) {
    const cand = nodeById.get(candId)
    if (!cand || cand.status !== 'queued') continue
    const incoming = edges.filter((e) => e.targetNodeId === candId)
    const allUpstreamReady = incoming.every((e) => {
      if (!cascadeSet.has(e.sourceNodeId)) return true
      const src = nodeById.get(e.sourceNodeId)
      return src?.status === 'succeeded'
    })
    if (!allUpstreamReady) continue
    const affinity = resolveNodeAffinity(deps.providers, userId, cand, projectSettings)
    const payload: WorkflowNodeTaskPayload = {
      nodeId: candId,
      runId,
      cascadeIds: [...cascadeIds],
    }
    const enq = await enqueueStudioTask(c, {
      projectId,
      kind: 'workflow_node',
      payload: payload as unknown as Record<string, unknown>,
      idempotencyKey: `wf:${runId}:${candId}`,
      ...(affinity ? { affinity } : {}),
    })
    if (enq.created) {
      triggered.push(candId)
      await appendStudioEvent(c, projectId, 'workflow.node_status', {
        nodeId: candId,
        status: 'queued',
        progress: 5,
        progressLabel: '上游已就绪，开始执行',
        runId,
      })
    }
  }
  return triggered
}

/**
 * Execute one leased `workflow_node` studio task, persist outputs & billing under lease,
 * and trigger the next DAG wave for any downstream nodes whose dependencies are now satisfied.
 */
export async function executeWorkflowNodeTask(
  deps: ExecuteDeps,
  task: StudioTask,
  signal: AbortSignal,
): Promise<void> {
  const pl = task.payload as Partial<WorkflowNodeTaskPayload>
  if (typeof pl.nodeId !== 'string' || !UUID_RE.test(pl.nodeId)) {
    throw new MediaProviderError('INVALID_TASK', false, 'workflow_node task missing valid nodeId')
  }
  const nodeId = pl.nodeId
  const runId = typeof pl.runId === 'string' && pl.runId ? pl.runId : task.id
  const cascadeIds = Array.isArray(pl.cascadeIds)
    ? pl.cascadeIds.filter((x): x is string => typeof x === 'string' && UUID_RE.test(x))
    : []

  const project = await projectOf(deps.pool, task.projectId)
  if (!project) {
    await withLease(deps.pool, task, async (c) => {
      await finishStudioTask(c, task, { status: 'canceled', error: 'project not found' })
    })
    return
  }

  const [nodesRes, edgesRes] = await Promise.all([
    deps.pool.query<NodeDbRow>('SELECT * FROM studio_workflow_nodes WHERE project_id = $1', [
      task.projectId,
    ]),
    deps.pool.query<EdgeDbRow>('SELECT * FROM studio_workflow_edges WHERE project_id = $1 ORDER BY created_at, id', [
      task.projectId,
    ]),
  ])
  const nodes = nodesRes.rows.map(mapNodeRow)
  const edges = edgesRes.rows.map(mapEdgeRow)
  const node = nodes.find((n) => n.id === nodeId)
  if (!node) {
    await withLease(deps.pool, task, async (c) => {
      await finishStudioTask(c, task, { status: 'canceled', error: 'workflow node deleted' })
    })
    return
  }

  await reportNodeProgress(deps.pool, task.projectId, nodeId, runId, 15, '正在调用模型...')
  const inputs = await collectUpstreamInputs(deps.pool, task.projectId, nodeId, nodes, edges)

  const outcome = await dispatchWorkflowNode(deps, task, signal, {
    node,
    runId,
    userId: BigInt(project.user_id),
    uid: project.user_id,
    projectAspect: project.aspect,
    projectSettings: project.settings ?? {},
    nodes,
    edges,
    inputs,
  })

  await withLease(deps.pool, task, async (c) => {
    await c.query('SELECT 1 FROM studio_projects WHERE id = $1 FOR UPDATE', [task.projectId])

    let finalCostCredits = outcome.costCredits
    if (outcome.creativeCharge && outcome.creativeCharge.price > 0n && outcome.takeId) {
      finalCostCredits = await settleCreativeChargeInTx(c, {
        uid: outcome.creativeCharge.uid,
        projectId: task.projectId,
        takeId: outcome.takeId,
        price: outcome.creativeCharge.price,
        jobKind: outcome.creativeCharge.jobKind,
        provider: outcome.creativeCharge.provider,
      })
    }

    if (outcome.takeId) {
      await c.query(
        `UPDATE studio_takes
         SET status = 'succeeded', blob_sha = $2, cost_credits = $3,
             provider_ref = COALESCE($4::jsonb, provider_ref),
             model = COALESCE($5, model),
             meta = meta || $6::jsonb, finished_at = NOW()
         WHERE id = $1`,
        [
          outcome.takeId,
          outcome.blobSha ?? null,
          finalCostCredits.toString(),
          outcome.providerRef ? JSON.stringify(outcome.providerRef) : null,
          outcome.model ? outcome.model.slice(0, 64) : null,
          JSON.stringify(outcome.takeMeta ?? { workflowNodeId: nodeId, runId }),
        ],
      )
    }

    if (finalCostCredits > 0n || task.reservedCredits > 0n) {
      await bookTaskCharge(c, task, finalCostCredits, { release: true })
    }

    const doneLabel = outcome.progressLabel ?? '已完成'
    await c.query(
      `UPDATE studio_workflow_nodes
       SET status = 'succeeded', stale = FALSE, progress = 100, progress_label = $3,
           active_take_id = $4, output_data = $5::jsonb, last_error = NULL, updated_at = NOW()
       WHERE id = $1 AND project_id = $2`,
      [
        nodeId, task.projectId, doneLabel, outcome.activeTakeId,
        serializeWorkflowResult(outcome.outputData, outcome.activeTakeId, runId, task.id),
      ],
    )

    if (node.kind === 'compose_cut' && outcome.blobSha) {
      await c.query(
        `UPDATE studio_projects
            SET status = 'done', settings = settings - 'awaitingReason', rev = rev + 1, updated_at = NOW()
          WHERE id = $1 AND status IN ('draft', 'running', 'composing')`,
        [task.projectId],
      )
    }

    await appendStudioEvent(c, task.projectId, 'workflow.node_status', {
      nodeId,
      status: 'succeeded',
      progress: 100,
      progressLabel: doneLabel,
      activeTakeId: outcome.activeTakeId,
      costCredits: finalCostCredits.toString(),
      runId,
    })

    await triggerNextWave(
      c,
      deps,
      task.projectId,
      project.user_id,
      project.settings ?? {},
      runId,
      cascadeIds,
    )

    await finishStudioTask(c, task, { status: 'done' })
  })
  await outcome.afterCommit?.()
}

/**
 * Mark a workflow node task terminally failed, release any credit reservation,
 * and cancel downstream queued nodes belonging to the same batch.
 */
export async function failWorkflowNodeTask(
  deps: ExecuteDeps,
  task: StudioTask,
  err: unknown,
): Promise<void> {
  const pl = task.payload as Partial<WorkflowNodeTaskPayload>
  const nodeId = typeof pl.nodeId === 'string' && UUID_RE.test(pl.nodeId) ? pl.nodeId : null
  const runId = typeof pl.runId === 'string' && pl.runId ? pl.runId : task.id
  const cascadeIds = Array.isArray(pl.cascadeIds)
    ? pl.cascadeIds.filter((x): x is string => typeof x === 'string' && UUID_RE.test(x))
    : []

  const errCode =
    err instanceof MediaProviderError
      ? err.code
      : typeof (err as { code?: unknown })?.code === 'string'
        ? String((err as { code: string }).code)
        : 'WORKFLOW_NODE_FAILED'
  const rawMessage = err instanceof Error ? err.message : String(err ?? '节点执行失败')
  const advice = providerIssue(errCode) ?? rawMessage
  const errorMessage = `${errCode}: ${advice}`.slice(0, 500)

  let charged = BigInt(String(pl.booked ?? '0'))
  if (typeof pl.providerId === 'string' && pl.providerId) {
    const qaCharge = workflowQaChargeFor(pl.providerId)
    if (qaCharge) {
      const p = await projectOf(deps.pool, task.projectId)
      if (p) {
        const read = await qaCharge.read(deps.pool, BigInt(p.user_id), task.execRequestId).catch(
          () => null,
        )
        if (read !== null) charged = read
      }
    } else {
      const provider = deps.providers.get(pl.providerId)
      if (provider) {
        const p = await projectOf(deps.pool, task.projectId)
        if (p) {
          const read = await provider.chargedFor(BigInt(p.user_id), task.execRequestId).catch(() => null)
          if (read !== null) charged = read
        }
      }
    }
  }

  await withLease(deps.pool, task, async (c) => {
    await c.query('SELECT 1 FROM studio_projects WHERE id = $1 FOR UPDATE', [task.projectId])

    if (typeof pl.takeId === 'string' && UUID_RE.test(pl.takeId)) {
      await c.query(
        `UPDATE studio_takes
         SET status = 'failed', error_code = $2, cost_credits = $3, finished_at = NOW()
         WHERE id = $1 AND status IN ('queued','running')`,
        [pl.takeId, errCode.replace(/[^A-Z0-9_]/g, '_').slice(0, 64) || 'FAILED', charged.toString()],
      )
    }

    if (charged > 0n || task.reservedCredits > 0n) {
      await bookTaskCharge(c, task, charged, { release: true })
    }

    if (nodeId) {
      await c.query(
        `UPDATE studio_workflow_nodes
         SET status = 'failed', progress = 0, progress_label = '执行失败',
             last_error = $3, updated_at = NOW()
         WHERE id = $1 AND project_id = $2`,
        [nodeId, task.projectId, errorMessage],
      )
      await appendStudioEvent(c, task.projectId, 'workflow.node_status', {
        nodeId,
        status: 'failed',
        progress: 0,
        progressLabel: '执行失败',
        error: errorMessage,
        runId,
      })

      const edgesRes = await c.query<EdgeDbRow>(
        'SELECT * FROM studio_workflow_edges WHERE project_id = $1',
        [task.projectId],
      )
      const downstream = collectDownstream([nodeId], edgesRes.rows.map(mapEdgeRow))
      const cancelIds =
        cascadeIds.length > 0
          ? downstream.filter((id) => cascadeIds.includes(id))
          : downstream
      if (cancelIds.length > 0) {
        const canceled = await c.query<{ id: string }>(
          `UPDATE studio_workflow_nodes
           SET status = 'canceled', progress = 0, progress_label = '上游失败已取消',
               last_error = $3, updated_at = NOW()
           WHERE project_id = $1 AND id = ANY($2::uuid[]) AND status = 'queued'
           RETURNING id::text AS id`,
          [task.projectId, cancelIds, `上游节点失败导致取消（${errCode}）`],
        )
        for (const row of canceled.rows) {
          await appendStudioEvent(c, task.projectId, 'workflow.node_status', {
            nodeId: row.id,
            status: 'canceled',
            progress: 0,
            progressLabel: '上游失败已取消',
            runId,
          })
        }
      }
    }

    await finishStudioTask(c, task, { status: 'failed', error: errorMessage })
  })
}

export class StudioWorkflowRunner {
  constructor(
    private readonly pool: Pool,
    private readonly store: StudioWorkflowStore,
    private readonly providers?: ProviderRegistry,
    private readonly kick?: (projectId: string) => void,
  ) {}

  enqueueRun(input: {
    userId: string
    projectId: string
    mode: WorkflowRunMode
    nodeId?: string
    nodeIds?: string[]
  }): Promise<EnqueueWorkflowRunResult> {
    return enqueueWorkflowRun({
      pool: this.pool,
      store: this.store,
      providers: this.providers,
      kick: this.kick,
      ...input,
    })
  }

  executeTask(deps: ExecuteDeps, task: StudioTask, signal: AbortSignal): Promise<void> {
    return executeWorkflowNodeTask(deps, task, signal)
  }

  failTask(deps: ExecuteDeps, task: StudioTask, err: unknown): Promise<void> {
    return failWorkflowNodeTask(deps, task, err)
  }
}
