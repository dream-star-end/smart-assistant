import { castSummary } from '../cast.js'
import { captionSource, proofStudioCaptions } from './captionListening.js'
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

import { HttpError } from '../../http/util.js'
import { parseLoudnormMeasureStderr } from '../compose/analyze.js'
import type { SubtitleCue } from '../compose/ass.js'
import { repairTranscriptBoundaries } from '../compose/subtitleSegments.js'
import { cutSourceRefs, planCut, polishPreservesAudio, prepareCut } from './composeCutPlan.js'
import {
  type FinalCutAvReviewResult,
  runStudioEditorAgent,
  verifyComposedFinalCut,
} from './editorAgent.js'
import {
  type CollectedInputs,
  type UpstreamMediaItem,
  imageRequest,
  musicRequest,
  speechRequest,
  videoRequest,
} from './nodeRequests.js'
export type { CollectedInputs, UpstreamMediaItem } from './nodeRequests.js'
import { getOwnedTrack } from '../music/ownerTracks.js'
import { audioDurationMs } from '../music/audioLength.js'
import { bookTaskCharge, reserveBudget } from '../orchestrator/budget.js'
import { finalQa, variantKey } from '../orchestrator/composeJob.js'
import {
  type CreativeJob,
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
import { contactSheet } from '../orchestrator/qa.js'
import { buildVideoReviewGuidance, prepareVideoReviewMedia, probeVideoDurationSec, type VideoReviewMode } from './videoReviewPrep.js'
import { speechParts } from '../orchestrator/speech.js'
import { workflowQaCharge, workflowQaChargeFor } from '../providers/charges.js'
import { studioFlowChannel } from '../providers/flowCapabilities.js'
import { type ProviderRegistry, STUDIO_MUSIC_SOURCES, studioMusicSource } from '../providers/registry.js'
import {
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
import { StudioWorkflowStore } from './store.js'
import { comparisonChoice, cutIdentity, renderOptions } from './cutIdentity.js'
import { checkFilmAdmission } from './filmFeatures.js'
import { forCut, settingsForWave } from './cutRevisions.js'
import type { ExportVariant } from '../orchestrator/composeJob.js'
import { pickVisual, validateVisual } from './visualRequest.js'
import {
  type ComposeEditMode,
  DEFAULT_TIMELINE,
  type TimelineClip,
  type WorkflowEdge,
  type WorkflowNode,
  type WorkflowNodeKind,
  type WorkflowNodeStatus,
  type WorkflowTimeline,
  collectDownstream,
  isUserLockedTimeline,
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
const IMAGE_EXT: Record<string, string> = {
  'image/png': 'png',
  'image/jpeg': 'jpg',
  'image/webp': 'webp',
}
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
  inputsKey?: string
  uploadShas?: Record<string, string>
  exportVariant?: ExportVariant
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
  operationId?: string
  receiptOnly?: boolean
  expectedRevisionId?: string | null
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
    validateAudioNode(node, hasTextEdge, creative, userId)
    return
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
    if (trackId) {
      const source = studioMusicSource(providerId)
      if (!source || !UUID_RE.test(trackId)) {
        throw new HttpError(400, 'INVALID_INPUT', '请选择可用的曲库音乐或清空配乐')
      }
      // Search and playback must use the same user-owned projection, including
      // prior generations. Never trust a cached blob when a track was removed.
      const row = source.scope === 'owner'
        ? await getOwnedTrack(db, userId, trackId)
        : (await db.query<{
            blob_sha: string
            title: string
            mime: string
            duration_ms: number | null
          }>(
            'SELECT blob_sha, title, mime, duration_ms FROM studio_music_catalog WHERE id = $1 AND active',
            [trackId],
          )).rows[0]
      if (!row?.blob_sha) throw new HttpError(409, 'TRACK_UNAVAILABLE', '原曲已不可用，请重新选曲或清空配乐')
      blobSha = row.blob_sha
      title = row.title
      mime = row.mime
      durationMs = row.duration_ms
    }
    return {
      activeTakeId: trackId || node.config.optional === true ? null : node.activeTakeId,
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
  const choice = comparisonChoice(node, stateById, edges)
  if (!choice?.ready) {
    throw new HttpError(409, 'STUDIO_SELECTION_REQUIRED', '请先选择已生成且可用的候选版本。')
  }
  const { edge, source } = choice
  return {
    activeTakeId: source.activeTakeId,
    outputData: {
      ...source.outputData,
      selectedSlot: edge.targetPort,
      sourceNodeId: source.id,
      sourcePort: edge.sourcePort,
      activeTakeId: source.activeTakeId,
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

  // Receipts have already been returned; this is a fresh request. Do not
  // repeat this admission for already queued tasks, chained waves or restores.
  checkFilmAdmission(input.userId, nodeById, graph.edges, targetSet)

  // A choice is a boundary, not an implicit vote for the first branch. Single
  // runs downstream also have to respect it, even if an earlier take exists.
  const choices = new Map(graph.nodes
    .filter((n) => n.kind === 'compare_select')
    .map((n) => [n.id, comparisonChoice(n, nodeById, graph.edges)] as const))
  const open: string[] = []
  for (const [id, choice] of choices) {
    // An explicit comparison in this wave may apply a newly generated result.
    // Skipping the comparison requires its existing receipt to remain valid.
    if (!choice || (targetSet.has(id)
      ? !choice.ready && !targetSet.has(choice.source.id)
      : !choice.applied || targetSet.has(choice.source.id))) {
      open.push(id)
    }
  }
  if (open.length) {
    const dependencies = graph.edges.filter((e) =>
      !choices.has(e.targetNodeId) || choices.get(e.targetNodeId)?.edge === e)
    const paused = new Set([...open, ...collectDownstream(open, dependencies)])
    const blocked = [...targetSet].some(id => paused.has(id))
    if (blocked && (mode === 'single' || [...targetSet].every(id => paused.has(id)))) {
      throw new HttpError(409, 'STUDIO_SELECTION_REQUIRED', '请先在对比节点采纳已连接的候选版本，再继续生成。')
    }
    for (const id of paused) targetSet.delete(id)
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
  if (!input.receiptOnly) await input.creative?.prepareSound?.(userId)
  const runId = randomUUID()
  let orderedNodeIds: string[] = []
  const immediateNodeIds: string[] = []
  const queuedNodeIds: string[] = []
  const waitingNodeIds: string[] = []
  const taskIds: string[] = []
  const operationId = input.operationId
  if (operationId !== undefined && (typeof operationId !== 'string' || !UUID_RE.test(operationId))) {
    throw new HttpError(400, 'INVALID_INPUT', '无效的操作标识')
  }
  if (input.receiptOnly && !operationId) throw new HttpError(400, 'INVALID_INPUT', '查询回执需要操作标识')
  const expected = input.expectedRevisionId
  if (expected != null && (typeof expected !== 'string' || !UUID_RE.test(expected))) {
    throw new HttpError(400, 'INVALID_INPUT', '无效的剪辑版本')
  }
  const requestKey = JSON.stringify([mode, input.nodeId, input.nodeIds, Boolean(input.restrictToNodeIds),
    ...(expected === undefined ? [] : [expected])])
  const receipt = (): EnqueueWorkflowRunResult => ({
    deliveryReceiptVersion: 1, runId, orderedNodeIds, immediateNodeIds, queuedNodeIds, waitingNodeIds, taskIds,
  })

  const prior = await inTx(pool, async (c) => {
    const projRes = await c.query<{
      id: string; status: string; settings: Record<string, unknown>; brief: string; aspect: string
    }>(
      'SELECT id::text AS id, status, settings, brief, aspect FROM studio_projects WHERE id = $1 AND user_id = $2 AND deleted_at IS NULL FOR UPDATE',
      [projectId, userId],
    )
    const project = projRes.rows[0]
    if (!project) throw new HttpError(404, 'NOT_FOUND', 'studio project not found')
    if (operationId) {
      const r = await c.query<{request_key:string;receipt:EnqueueWorkflowRunResult}>(
        'SELECT request_key, receipt FROM studio_run_receipts WHERE project_id=$1 AND operation_id=$2',
        [projectId,operationId])
      if (r.rows[0]) {
        if (r.rows[0].request_key !== requestKey) {
          throw new HttpError(409,'STUDIO_OPERATION_CHANGED','同一操作标识不能重复用于不同范围。')
        }
        return r.rows[0].receipt
      }
    }
    if (input.receiptOnly) {
      throw new HttpError(404, 'STUDIO_RECEIPT_MISSING', '暂未查到操作回执，未重新提交。')
    }
    const remember = async () => {
      if (operationId) await c.query(
        'INSERT INTO studio_run_receipts(project_id, operation_id, request_key, receipt) VALUES ($1,$2,$3,$4::jsonb)',
        [projectId,operationId,requestKey,JSON.stringify(receipt())])
    }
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
    if (expected !== undefined) {
      const target = orderedNodeIds.length === 1 ? nodeById.get(orderedNodeIds[0]!) : undefined
      if (mode !== 'single' || target?.kind !== 'compose_cut') {
        throw new HttpError(400, 'INVALID_INPUT', '指定版本仅可合成一个分支')
      }
      const scoped = await forCut(c, projectId, project.settings, target.id)
      const timeline = scoped.workflowTimeline as WorkflowTimeline | undefined
      if ((timeline?.revisionId ?? null) !== expected) {
        throw new HttpError(409, 'STUDIO_REVISION_CHANGED', '刚保存的剪辑已变化，请先核对再导出。')
      }
      if (target.status === 'queued' || target.status === 'running') {
        throw new HttpError(409, 'STUDIO_WORKFLOW_ACTIVE', '这个分支仍在合成，当前剪辑已保存。')
      }
    }
    if (orderedNodeIds.length === 0) return remember()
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
    const cuts = readyEntries.filter(entry => entry.kind === 'compose_cut')
    const resolveSettings = await settingsForWave(c, projectId, project.settings, cuts)
    const refs = new Map(cuts.map(cut => [cut.id, cutSourceRefs(cut.id, resolveSettings(cut.id), graph.edges)]))
    const uploads = mode === 'single' && cuts.length
      ? await resolveCutUploads(c, projectId, userId, stateById, [...refs.values()].flat())
      : undefined
    for (const entry of readyEntries) {
      const affinity = resolveNodeAffinity(providers, userId, entry, project.settings ?? {})
      const payload: WorkflowNodeTaskPayload = {
        nodeId: entry.id,
        runId,
        cascadeIds,
      }
      if (entry.kind === 'compose_cut') {
        const settings = resolveSettings(entry.id)
        payload.inputsKey = cutIdentity(entry,[...stateById.values()],graph.edges,settings,project.aspect)
        if (uploads?.size) {
          const shas: Record<string, string> = {}
          for (const ref of refs.get(entry.id) ?? []) {
            const upload = uploads.get(ref.id)
            if (upload) shas[ref.id] = upload.blob_sha
          }
          if (Object.keys(shas).length) payload.uploadShas = shas
        }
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
    await remember()
  })
  if (prior) return prior
  if (taskIds.length > 0) input.kick?.(projectId)
  return receipt()
}

// Resolve only the selected cut's uploads. Do not run their nodes, mark them
// ready, or include them in the receipt. Recheck access and bytes at lease time,
// before an optional paid editor can see a missing or substituted input.
async function resolveCutUploads(
  db: Pool | PoolClient,
  projectId: string,
  userId: string,
  nodes: ReadonlyMap<string, WorkflowNode>,
  refs: ReturnType<typeof cutSourceRefs>,
  task?: Partial<WorkflowNodeTaskPayload>,
) {
  type Upload = { id: string; blob_sha: string; mime: string }
  const uploads = new Map<string, Upload>()
  const ids = new Set<string>()
  const hashes = new Set<string>()
  const missing = (message: string) => task
    ? new MediaProviderError('STUDIO_SOURCE_MISSING', false, message)
    : new HttpError(409, 'STUDIO_SOURCE_MISSING', message)
  const wanted = refs.flatMap(ref => {
    const node = nodes.get(ref.id)
    const where = `${ref.position}「${ref.label || node?.label || ref.id}」`
    if (!node || node.projectId !== projectId) throw missing(`${where}的来源节点已移除，请重新选择素材`)
    if (node.activeTakeId) return []
    if (node.kind !== 'source_asset') {
      if (node.kind.startsWith('gen_') && !str(node.outputData?.blobSha)) {
        throw missing(`${where}还没有可用结果，请先生成或重新选择素材`)
      }
      return []
    }
    const id = str(node.config.assetId).toLowerCase()
    const sha = str(node.config.blobSha)
    // Legacy, already materialized direct blobs still go through blobs.open.
    if (!id && node.status === 'succeeded' && !node.stale && str(node.outputData?.blobSha)) return []
    if (id) {
      if (!UUID_RE.test(id)) throw missing(`${where}的素材标识无效，请重新选择素材`)
      ids.add(id)
    } else if (/^[a-f0-9]{64}$/.test(sha)) hashes.add(sha)
    else throw missing(`${where}未绑定素材，请先上传或重新选择素材`)
    return [{ ref, where, id, sha }]
  })
  if (!wanted.length) return uploads
  const { rows } = await db.query<Upload>(
    `SELECT a.id::text AS id, a.blob_sha, b.mime
       FROM studio_assets a JOIN studio_blobs b ON b.sha256 = a.blob_sha
      WHERE a.project_id = $1 AND a.user_id = $2
        AND (a.id = ANY($3::uuid[]) OR a.blob_sha = ANY($4::text[]))
        AND EXISTS (SELECT 1 FROM studio_blob_refs r WHERE r.user_id = a.user_id AND r.sha256 = a.blob_sha)`,
    [projectId, userId, [...ids], [...hashes]],
  )
  const byId = new Map(rows.map(row => [row.id, row]))
  const bySha = new Map(rows.map(row => [row.blob_sha, row]))
  for (const { ref, where, id, sha } of wanted) {
    const row = id ? byId.get(id) : bySha.get(sha)
    // A timeline can explicitly place a video's audio at another time. Ordinary
    // audio edges still require audio assets; never change project/owner checks.
    const embedded = ref.kind === 'audio' && ref.embedded && row?.mime?.startsWith('video/')
    if (!row?.blob_sha || (sha && sha !== row.blob_sha) || (!embedded && !row.mime?.startsWith(`${ref.kind}/`))) {
      throw missing(`${where}的${ref.kind === 'video' ? '视频' : '音频'}不可用，请重新选择本项目素材`)
    }
    if (task?.uploadShas?.[ref.id] && task.uploadShas[ref.id] !== row.blob_sha) {
      throw new MediaProviderError('STUDIO_REVISION_CHANGED', false, `${where}的素材已变化，请核对后重新合成`)
    }
    uploads.set(ref.id, row)
  }
  return uploads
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
      const raw = parseCues(out.cues)
      const parsed = src.kind === 'proc_stt' ? repairTranscriptBoundaries(raw) : raw
      cues.push(...parsed)
      if (parsed.length > 0) cueGroups.push({ nodeId: src.id, cues: parsed })
    }

    const isDataOnlyPort =
      e.targetPort === 'cues' ||
      e.targetPort === 'text' ||
      e.sourcePort === 'cues' ||
      e.sourcePort === 'text'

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

    if (media && !isDataOnlyPort) {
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
    deps.onProviderStart?.(input.provider.affinity())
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
    if (!out.cues?.length || !input.source) {
      throw new MediaProviderError('NO_OUTPUT', false, '未识别到有效的字幕时间轴')
    }
    const { cues, captionProof, costCredits } = await proofStudioCaptions(
      deps, task, input.uid, input.source, out.cues, signal,
    )
    const transcript = cues.map((c) => c.text).join('\n')
    return {
      activeTakeId: input.passthroughTakeId ?? null,
      costCredits,
      outputData: {
        mediaKind: 'cues',
        captionProof,
        costCredits: costCredits.toString(),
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

async function prepareQaInspectPayload(args: {
  deps: ExecuteDeps
  task: StudioTask
  signal: AbortSignal
  userId: bigint
  modelId: string
  image?: UpstreamMediaItem
  video?: UpstreamMediaItem
  refBuffers: Buffer[]
  criteria: string
}): Promise<{
  image?: { mediaType: 'image/png' | 'image/jpeg' | 'image/gif' | 'image/webp'; data: string }
  media?: Awaited<ReturnType<typeof prepareVideoReviewMedia>>['media']
  reviewMode?: VideoReviewMode
  audioInspected?: boolean
  prompt: string
}> {
  const { deps, task, signal, userId, modelId, image, video, refBuffers, criteria } = args
  if (image) {
    const f = await openBlobWithCatalogFallback(deps, userId, image.blobSha)
    const rawBuf = await readFile(f.path)
    const hasRefs = refBuffers.length > 0
    const imageBuf = hasRefs ? (await contactSheet([rawBuf], refBuffers)).jpeg : rawBuf
    const mediaType: 'image/png' | 'image/jpeg' | 'image/gif' | 'image/webp' =
      hasRefs || !VISION_MEDIA_TYPES.has(f.mime)
        ? 'image/jpeg'
        : (f.mime as 'image/png' | 'image/jpeg' | 'image/gif' | 'image/webp')
    const anchorGuide = hasRefs
      ? `图中左侧 F1 为待检画面，右侧 R1${refBuffers.length > 1 ? `–R${refBuffers.length}` : ''} 为跨镜一致性锚点参考图。请重点核验：人物身份/服装一致性、场景光影连贯性、衔接跳变。`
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
    return { image: { mediaType, data: imageBuf.toString('base64') }, prompt }
  }
  const runner = deps.compose
  if (!runner?.configured()) {
    throw new MediaProviderError(
      'STUDIO_PROVIDER_UNCONFIGURED',
      false,
      '视频抽帧沙箱未配置，暂无法对视频执行视觉质检',
    )
  }
  const f = await openBlobWithCatalogFallback(deps, userId, video!.blobSha)
  const sec = video?.durationMs && video.durationMs > 0 ? video.durationMs / 1000
    : await probeVideoDurationSec(runner, f.path, 'wfq-' + task.id, 0, signal)
  if (!(sec > 0)) throw new MediaProviderError('INVALID_INPUT', false, '无法确认素材时长，未执行审片')
  const prepared = await prepareVideoReviewMedia({
    compose: runner,
    videoPath: f.path,
    durationSec: sec,
    modelId,
    refBuffers,
    jobIdPrefix: `wfq-${task.id}-e${task.epoch}`,
    signal,
  })
  const prompt = [
    '你是专业影视音画质检员，请严格审查输入视频。',
    buildVideoReviewGuidance(prepared.mode, prepared.hasAudio, refBuffers.length, prepared),
    criteria ? `重点检查标准：${criteria}` : '',
    '请只输出一个 JSON 对象，不要附加 Markdown 或解释：',
    '{"passed":true,"score":0.9,"issues":["若无问题留空数组"],"summary":"一句简短中文结论"}',
  ]
    .filter(Boolean)
    .join('\n')
  return {
    image: prepared.image,
    media: prepared.media,
    reviewMode: prepared.mode,
    audioInspected: prepared.hasAudio,
    prompt,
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

  const modelId = directorModelOf(input.projectSettings)
  const criteria = [input.inputs.text, str(input.node.config.criteria)]
    .filter(Boolean)
    .join('；')
  const payload = await prepareQaInspectPayload({
    deps,
    task,
    signal,
    userId: input.userId,
    modelId,
    image,
    video,
    refBuffers,
    criteria,
  })

  const res = await deps.grok({
    userId: input.userId,
    containerId: null,
    requestId: task.execRequestId,
    attempt: Math.max(0, task.attempts - 1),
    model: modelId,
    prompt: payload.prompt,
    ...(payload.image ? { image: payload.image } : {}),
    ...(payload.media ? { media: payload.media } : {}),
    billTo: 'user',
    signal,
  })
  const charged = await workflowQaCharge.read(deps.pool, input.userId, task.execRequestId).catch(() => 0n)
  const parsed = parseQaInspectJson(res.text)
  return {
    activeTakeId: media.takeId,
    costCredits: charged,
    outputData: {
      verified: parsed.verified,
      passed: parsed.passed,
      score: parsed.score,
      issues: parsed.issues,
      summary: parsed.summary,
      mediaKind: image ? 'image' : 'video',
      blobSha: media.blobSha,
      mime: media.mime,
      takeId: media.takeId,
      ...(media.durationMs ? { durationMs: media.durationMs } : {}),
      ...(payload.reviewMode ? { reviewMode: payload.reviewMode, audioInspected: parsed.verified && payload.audioInspected } : {}),
      anchorCount: refBuffers.length,
      model: res.model,
      costCredits: charged.toString(),
    },
  }
}

function parseQaInspectJson(raw: string): {
  verified: boolean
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
      if (typeof obj.passed !== 'boolean' || typeof obj.score !== 'number' ||
          !Number.isFinite(obj.score) || obj.score < 0 || obj.score > 100) throw new Error('invalid QA verdict')
      const scoreRaw = obj.score
      const score = round2(scoreRaw > 1 ? scoreRaw / 100 : scoreRaw)
      const passed = obj.passed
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
      return { verified: true, passed, score, issues, summary }
    } catch {
      /* fall through to plain summary */
    }
  }
  return {
    verified: false,
    passed: false,
    score: 0,
    issues: ['未收到有效的结构化质检结论'],
    summary: '质检结果无法核实，未判定通过。',
  }
}

interface NodeContext {
  node: WorkflowNode
  runId: string
  userId: bigint
  uid: string
  projectTitle?: string
  projectBrief?: string
  projectTargetSec?: number
  projectAspect: '16:9' | '9:16' | '1:1'
  projectSettings: Record<string, unknown>
  headRevisionId?: string | null
  nodes: readonly WorkflowNode[]
  edges: readonly WorkflowEdge[]
  inputs: CollectedInputs
}

type CutPlan = ReturnType<typeof planCut>

async function probeClipAudio(
  runner: NonNullable<ExecuteDeps['compose']>, jobId: string, signal: AbortSignal, plan: CutPlan,
) {
  const { spec, clipKnownHasAudio, clipAudioGainDb } = plan
  const { clips } = spec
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

function cutOutcome(
  input: NodeContext,
  plan: CutPlan,
  takeId: string,
  blobSha: string,
  srtSha: string | null,
  qa: ReturnType<typeof finalQa>,
  extra?: {
    costCredits?: bigint
    editorReport?: Record<string, unknown>
    finalAvReview?: Record<string, unknown>
  },
): NodeExecutionOutcome {
  const { resolution, subtitles, grade, seamTrimSec, transition, keepVideoAudio } = plan.request
  const durationMs = Math.round((qa.durationSec ?? plan.expectedSec) * 1000)
  const variant = { resolution, subtitles }
  return {
    activeTakeId: takeId,
    takeId,
    blobSha,
    costCredits: extra?.costCredits ?? 0n,
    model: 'ffmpeg',
    takeMeta: {
      workflowNodeId: input.node.id,
      runId: input.runId,
      variant,
      variantKey: variantKey(variant),
      clipMap: plan.clipMap,
      ...(plan.cues.length ? { cues: plan.cues } : {}),
      ...variant,
      srtSha,
      qa,
      durationMs,
    },
    outputData: {
      mediaKind: 'video',
      blobSha,
      mime: 'video/mp4',
      takeId,
      srtSha,
      qa,
      ...variant,
      grade,
      seamTrimSec,
      transition,
      clipMap: plan.clipMap,
      ...(plan.cues.length ? { cues: plan.cues } : {}),
      keepVideoAudio,
      durationMs,
      ...(extra?.editorReport ? { editorReport: extra.editorReport } : {}),
      ...(extra?.finalAvReview ? { finalAvReview: extra.finalAvReview } : {}),
    },
  }
}

function isAbortOrLeaseError(err: unknown, signal: AbortSignal): boolean {
  return (
    signal.aborted ||
    err instanceof LeaseLostError ||
    (err instanceof Error && err.name === 'AbortError')
  )
}

function parseComposeEditMode(raw: unknown): ComposeEditMode {
  const s = str(raw)
  return s === 'ai_first_cut' || s === 'ai_always' ? s : 'direct'
}

async function maybeRunAutoEditorForCut(
  deps: ExecuteDeps,
  task: StudioTask,
  signal: AbortSignal,
  input: NodeContext,
  runner: NonNullable<ExecuteDeps['compose']>,
  editMode: ComposeEditMode,
): Promise<{ input: NodeContext; editorReport?: Record<string, unknown>; costCredits: bigint }> {
  if (editMode === 'direct' || !deps.grok) {
    return { input, costCredits: 0n }
  }
  const savedTimeline = input.projectSettings.workflowTimeline as Partial<WorkflowTimeline> | undefined
  const sameBranch = !savedTimeline?.composeNodeId || savedTimeline.composeNodeId === input.node.id
  if (!sameBranch || isUserLockedTimeline(savedTimeline, input.node.id) ||
      (editMode === 'ai_first_cut' && savedTimeline?.editedBy === 'editor_agent')) {
    return { input, costCredits: 0n }
  }

  await reportNodeProgress(
    deps.pool,
    task.projectId,
    input.node.id,
    input.runId,
    15,
    '剪辑 Agent 正在分析波形、切镜与音画节奏...',
  )
  try {
    const currentTimeline: WorkflowTimeline = {
      ...DEFAULT_TIMELINE,
      ...(savedTimeline && typeof savedTimeline === 'object' ? savedTimeline : {}),
      clips: Array.isArray(savedTimeline?.clips) ? savedTimeline.clips : [],
      audioTracks: Array.isArray(savedTimeline?.audioTracks) ? savedTimeline.audioTracks : [],
    }
    const editorRes = await runStudioEditorAgent({
      pool: deps.pool,
      blobs: deps.blobs,
      compose: runner,
      grok: deps.grok,
      userId: input.uid,
      projectId: task.projectId,
      directorModel: directorModelOf(input.projectSettings),
      composeNodeId: input.node.id,
      mode: editMode,
      signal,
      preloadedGraph: {
        nodes: [...input.nodes],
        edges: [...input.edges],
        timeline: currentTimeline,
        headRevisionId: input.headRevisionId,
      },
      preloadedProject: {
        title: input.projectTitle ?? '',
        brief: input.projectBrief,
        targetSec: input.projectTargetSec,
        aspect: input.projectAspect,
        settings: input.projectSettings,
      },
    })
    if (!editorRes.ok) {
      console.warn(
        `[media-studio] compose_cut editor agent failed for node ${input.node.id}, degrading to direct compose: ${editorRes.summary}`,
      )
      return { input, costCredits: editorRes.costCredits }
    }
    if (editorRes.skipped || !editorRes.timeline) {
      return { input, costCredits: editorRes.costCredits }
    }
    const nextSettings: Record<string, unknown> = {
      ...input.projectSettings,
      workflowTimeline: editorRes.timeline,
    }
    const nextConfig: Record<string, unknown> = editorRes.composeConfigPatch
      ? { ...input.node.config, ...editorRes.composeConfigPatch, editMode }
      : input.node.config
    return {
      input: {
        ...input,
        node: { ...input.node, config: nextConfig },
        projectSettings: nextSettings,
        headRevisionId: editorRes.timeline.revisionId ?? input.headRevisionId,
      },
      editorReport: {
        summary: editorRes.summary,
        editedBy: editorRes.timeline.editedBy ?? 'editor_agent',
        clipCount: editorRes.timeline.clips.length,
        audioTrackCount: editorRes.timeline.audioTracks.length,
        ...(editorRes.data ? { details: editorRes.data } : {}),
      },
      costCredits: editorRes.costCredits,
    }
  } catch (err) {
    if (isAbortOrLeaseError(err, signal)) throw err
    console.warn(
      `[media-studio] compose_cut editor agent error for node ${input.node.id}, degrading to direct compose:`,
      err instanceof Error ? err.message : String(err),
    )
    return { input, costCredits: 0n }
  }
}

async function buildCutPlanForInput(
  deps: ExecuteDeps,
  projectId: string,
  input: NodeContext,
): Promise<CutPlan> {
  const cut = prepareCut(input)
  const timelineTakeIds = [
    ...new Set(cut.takeIds.filter((id): id is string => typeof id === 'string' && UUID_RE.test(id))),
  ]
  const shaByTake = new Map<string, string>()
  if (timelineTakeIds.length > 0) {
    const r = await deps.pool.query<{ id: string; blob_sha: string | null }>(
      'SELECT id::text AS id, blob_sha FROM studio_takes WHERE project_id = $1 AND id = ANY($2::uuid[])',
      [projectId, timelineTakeIds],
    )
    for (const row of r.rows) if (row.blob_sha) shaByTake.set(row.id, row.blob_sha)
  }
  return planCut(input, cut, shaByTake)
}

async function renderAndProbeCut(
  deps: ExecuteDeps,
  runner: NonNullable<ExecuteDeps['compose']>,
  jobId: string,
  qaJob: string,
  signal: AbortSignal,
  userId: bigint,
  plan: CutPlan,
): Promise<{ filmPath: string; qa: ReturnType<typeof finalQa> }> {
  const { inDir } = await runner.prepare(jobId)
  for (const [name, sha] of Object.entries(plan.files)) {
    try {
      const f = await openBlobWithCatalogFallback(deps, userId, sha)
      await copyFile(f.path, join(inDir, name))
    } catch (error) {
      if (isAbortOrLeaseError(error, signal)) throw error
      const missingBlob = error instanceof MediaProviderError && error.code === 'INPUT_MISSING'
      const io = error as NodeJS.ErrnoException | null
      if (!missingBlob && !(io?.code === 'ENOENT' && io.syscall === 'copyfile')) throw error
      const clip = plan.spec.clips.findIndex(c => c.file === name)
      const where = clip >= 0 ? `第 ${clip + 1} 段画面` : plan.spec.music?.file === name
        ? '背景音乐' : `第 ${(plan.spec.voice?.findIndex(a => a.file === name) ?? 0) + 1} 条配音或音效`
      throw new MediaProviderError('INPUT_MISSING', false, `${where}的文件不存在或无访问权限，请重新选择素材`)
    }
  }
  for (const [name, content] of Object.entries(plan.texts)) {
    await writeFile(join(inDir, name), content)
  }
  if (plan.request.keepVideoAudio) await probeClipAudio(runner, jobId, signal, plan)
  const checked = new Set(plan.spec.clips.filter(c => c.hasAudio).map(c => c.file))
  for (const { file } of [...(plan.spec.voice ?? []), ...(plan.spec.music ? [plan.spec.music] : [])]) {
    if (!file.endsWith('.mp4') || checked.has(file)) continue
    const probe = await runner.run(jobId, { op: 'probe', file }, signal)
    const streams = (probe.stdoutJson as { streams?: Array<{ codec_type?: string }> } | undefined)?.streams
    if (!Array.isArray(streams) || !streams.some(s => s?.codec_type === 'audio'))
      throw new MediaProviderError('INVALID_INPUT', false, '提取原声的视频没有可用音轨，请重新选择或静音')
    checked.add(file)
  }
  const out = await runner.run(jobId, { op: 'compose', spec: plan.spec }, signal)
  let film = out.outputs.find((o) => o.name === 'final.mp4')
  if (!film) {
    throw new MediaProviderError('COMPOSE_OUTPUT', false, '合成沙箱未输出 final.mp4')
  }
  const probeDir = await runner.prepare(qaJob)
  await copyFile(film.path, join(probeDir.inDir, 'final.mp4'))
  const probe = await runner.run(qaJob, { op: 'probe', file: 'final.mp4' }, signal)
  let qa = finalQa(probe.stdoutJson, plan.expectedSec)

  if (plan.request.loudnormTwoPass === true && plan.spec.loudness && qa.hasAudio) {
    try {
      const targetLufs = plan.spec.loudness.targetLufs
      const measureRes = await runner.run(
        qaJob,
        { op: 'loudnorm_measure', file: 'final.mp4', targetLufs },
        signal,
      )
      const measured = parseLoudnormMeasureStderr(measureRes.stderrText ?? '')
      if (
        measured &&
        (Math.abs(measured.inputI - targetLufs) > 1.5 || measured.inputTp > -1.0)
      ) {
        const secondOut = await runner.run(
          jobId,
          { op: 'compose', spec: { ...plan.spec, loudness: { targetLufs, measured } } },
          signal,
        )
        const secondFilm = secondOut.outputs.find((o) => o.name === 'final.mp4')
        if (secondFilm) {
          film = secondFilm
          await copyFile(film.path, join(probeDir.inDir, 'final.mp4'))
          const secondProbe = await runner.run(qaJob, { op: 'probe', file: 'final.mp4' }, signal)
          qa = finalQa(secondProbe.stdoutJson, plan.expectedSec)
        }
      }
    } catch (err) {
      if (isAbortOrLeaseError(err, signal)) throw err
      console.warn(
        '[media-studio] compose_cut two-pass loudnorm skipped, keeping first-pass output:',
        err instanceof Error ? err.message : String(err),
      )
    }
  }
  return { filmPath: film.path, qa }
}

function resolveBaseTimelineForPolish(input: NodeContext): WorkflowTimeline | null {
  const saved = input.projectSettings.workflowTimeline as Partial<WorkflowTimeline> | undefined
  const sameBranch = !saved?.composeNodeId || saved.composeNodeId === input.node.id
  if (sameBranch && saved && Array.isArray(saved.clips) && saved.clips.length > 0) {
    return {
      ...DEFAULT_TIMELINE,
      ...saved,
      clips: saved.clips,
      audioTracks: Array.isArray(saved.audioTracks) ? saved.audioTracks : [],
    }
  }
  if (!input.inputs.videos.length) return null
  return {
    ...DEFAULT_TIMELINE,
    composeNodeId: input.node.id,
    editedBy: 'editor_agent',
    clips: input.inputs.videos.map((v, i) => {
      const dur = Math.max(0.5, round2((v.durationMs ?? 5000) / 1000))
      return {
        id: `clip-${i + 1}`,
        nodeId: v.nodeId,
        ...(v.takeId ? { takeId: v.takeId } : {}),
        blobSha: v.blobSha,
        label: v.label || `片段 ${i + 1}`,
        inSec: 0,
        outSec: dur,
        durationSec: dur,
        transition: 'cut',
      }
    }),
  }
}

function applySuggestedClipTrims(
  timeline: WorkflowTimeline,
  trims: NonNullable<FinalCutAvReviewResult['suggestedClipTrims']>,
): { timeline: WorkflowTimeline; appliedCount: number } {
  if (!trims.length || !timeline.clips.length) return { timeline, appliedCount: 0 }
  const nextClips: TimelineClip[] = timeline.clips.map((c) => ({ ...c }))
  let appliedCount = 0
  for (const trim of trims) {
    let idx = -1
    if (
      typeof trim.clipIndex === 'number' &&
      Number.isInteger(trim.clipIndex) &&
      trim.clipIndex >= 0 &&
      trim.clipIndex < nextClips.length
    ) {
      idx = trim.clipIndex
    } else if (typeof trim.nodeId === 'string' && trim.nodeId.trim()) {
      const targetId = trim.nodeId.trim()
      idx = nextClips.findIndex((c) => c.nodeId === targetId)
    }
    if (idx < 0) continue
    const clip = nextClips[idx]!
    const maxDur = Math.max(0.5, Number(clip.durationSec) || Number(clip.outSec) || 5)
    const candIn =
      typeof trim.inSec === 'number' && Number.isFinite(trim.inSec)
        ? round2(Math.max(0, Math.min(maxDur - 0.5, trim.inSec)))
        : clip.inSec
    const candOut =
      typeof trim.outSec === 'number' && Number.isFinite(trim.outSec)
        ? round2(Math.max(candIn + 0.5, Math.min(maxDur, trim.outSec)))
        : clip.outSec
    if (candOut - candIn < 0.5) continue
    if (Math.abs(candIn - clip.inSec) < 0.02 && Math.abs(candOut - clip.outSec) < 0.02) continue
    clip.inSec = candIn
    clip.outSec = candOut
    appliedCount++
  }
  if (appliedCount === 0) return { timeline, appliedCount: 0 }
  return {
    timeline: { ...timeline, clips: nextClips, editedAt: new Date().toISOString() },
    appliedCount,
  }
}

async function maybeVerifyAndPolishCut(args: {
  deps: ExecuteDeps
  task: StudioTask
  signal: AbortSignal
  input: NodeContext
  runner: NonNullable<ExecuteDeps['compose']>
  editMode: ComposeEditMode
  plan: CutPlan
  filmPath: string
  qa: ReturnType<typeof finalQa>
  cleanupJobs: string[]
}): Promise<{
  plan: CutPlan
  filmPath: string
  qa: ReturnType<typeof finalQa>
  finalAvReview?: Record<string, unknown>
  polishedRevisionId?: string
  costCredits: bigint
}> {
  const { deps, task, signal, input, runner, editMode, cleanupJobs } = args
  const { plan, filmPath, qa } = args
  if (editMode === 'direct' || !deps.grok || input.node.config.verifyFinalCut === false) {
    return { plan, filmPath, qa, costCredits: 0n }
  }
  let review: FinalCutAvReviewResult | undefined
  try {
    await reportNodeProgress(
      deps.pool,
      task.projectId,
      input.node.id,
      input.runId,
      82,
      '正在对成片执行原生音画终审...',
    )
    const saved = input.projectSettings.workflowTimeline as Partial<WorkflowTimeline> | undefined
    const sameBranch = !saved?.composeNodeId || saved.composeNodeId === input.node.id
    review = await verifyComposedFinalCut({
      pool: deps.pool,
      compose: runner,
      grok: deps.grok,
      userId: input.uid,
      projectId: task.projectId,
      modelId: directorModelOf(input.projectSettings),
      finalVideoPath: filmPath,
      durationSec: qa.durationSec ?? plan.expectedSec,
      editSummary: sameBranch ? saved?.editSummary : undefined,
      brief: input.projectBrief,
      targetSec: input.projectTargetSec,
      settings: input.projectSettings,
      clipMap: plan.clipMap,
      cues: plan.cues,
      castByNode: new Map(input.nodes.flatMap(node => {
        const { castRefs, castSummary: snapshot } = node.config
        if (node.kind !== 'gen_video' || !castRefs || node.stale ||
            saved?.clips?.some(c => c.nodeId === node.id && c.takeId && c.takeId !== node.activeTakeId)) return []
        const text = str(snapshot) || castSummary(input.projectSettings.cast, castRefs)
        return text ? [[node.id, text] as const] : []
      })),
      renderedSourceAudio: plan.spec.clips.some(c => c.hasAudio),
      signal,
    })
    if (
      review.verdict === 'fail' &&
      review.suggestedClipTrims &&
      review.suggestedClipTrims.length > 0 &&
      sameBranch &&
      !isUserLockedTimeline(saved, input.node.id)
    ) {
      const baseTimeline = resolveBaseTimelineForPolish(input)
      if (baseTimeline && baseTimeline.clips.length === plan.clipMap.length) {
        const { timeline: polishedTimeline, appliedCount } = applySuggestedClipTrims(
          baseTimeline,
          review.suggestedClipTrims,
        )
        const polishedPlan = appliedCount > 0 ? await buildCutPlanForInput(deps, task.projectId, {
          ...input,
          projectSettings: { ...input.projectSettings, workflowTimeline: polishedTimeline },
        }) : undefined
        if (polishedPlan && polishPreservesAudio(polishedPlan, input.inputs.audios)) {
          await reportNodeProgress(
            deps.pool,
            task.projectId,
            input.node.id,
            input.runId,
            90,
            '音画终审发现瑕疵，正在自动返修重渲...',
          )
          const polishJobId = `wfp-${task.id}-e${task.epoch}`
          const polishQaJob = `wfpq-${task.id}-e${task.epoch}`
          cleanupJobs.push(polishJobId, polishQaJob)
          const polishedRender = await renderAndProbeCut(
            deps,
            runner,
            polishJobId,
            polishQaJob,
            signal,
            input.userId,
            polishedPlan,
          )
          // Keep the reviewed render if the replacement fails the technical
          // probe, or an intervening user edit invalidates the proposed cut.
          if (polishedRender.qa.passed && (!qa.hasAudio || polishedRender.qa.hasAudio)) {
            signal.throwIfAborted()
            const changedClips = polishedTimeline.clips.flatMap((clip, i) => {
              const before = baseTimeline.clips[i]!
              return before.inSec === clip.inSec && before.outSec === clip.outSec ? [] : [i + 1]
            })
            const persisted = await new StudioWorkflowStore(deps.pool, undefined, 'leased').patchGraph(input.uid, task.projectId, {
              expectedRevisionId: input.headRevisionId === undefined ? saved?.revisionId ?? null : input.headRevisionId,
              expectedNodeIds: input.nodes.map(node => node.id),
              timeline: { ...polishedTimeline, editedBy: 'editor_agent' },
            })
            return {
              plan: polishedPlan,
              filmPath: polishedRender.filmPath,
              qa: polishedRender.qa,
              polishedRevisionId: persisted.timeline.revisionId,
              costCredits: review.costCredits,
              // The initial verdict concerns different bytes. Never advertise
              // it for this take or start another billable model call here.
              finalAvReview: {
                verdict: 'unverified', autoPolished: true, changedClips,
                recheckSpans: changedClips.map(number => {
                  const span = polishedPlan.clipMap[number - 1]!
                  return {
                    number,
                    startSec: round2(Math.max(0, span.startSec - 0.5)),
                    endSec: round2(Math.min(polishedPlan.expectedSec, span.endSec + 0.5)),
                  }
                }),
                summary: `已调整第 ${changedClips.join('、')} 镜，改动和相邻接缝待复核。`,
                reviewMode: 'none', audioInspected: false, issues: [],
              },
            }
          }
        }
      }
    }
    return {
      plan,
      filmPath,
      qa,
      costCredits: review.costCredits,
      finalAvReview: {
        verdict: review.verdict,
        summary: review.summary,
        reviewMode: review.reviewMode,
        audioInspected: review.audioInspected,
        issues: review.issues,
        ...(review.continuity ? { continuity: review.continuity } : {}),
        coverage: review.coverage,
        autoPolished: false,
      },
    }
  } catch (err) {
    if (isAbortOrLeaseError(err, signal)) throw err
    console.warn(
      `[media-studio] compose_cut final AV review failed for node ${input.node.id}, keeping rendered cut:`,
      err instanceof Error ? err.message : String(err),
    )
    return {
      plan, filmPath, qa, costCredits: review?.costCredits ?? 0n,
      finalAvReview: review
        ? { verdict: review.verdict, summary: review.summary, issues: review.issues,
            reviewMode: review.reviewMode, coverage: review.coverage, audioInspected: review.audioInspected, autoPolished: false }
        : { verdict: 'unverified', summary: '未能完成终审，保留原片。', reviewMode: 'none',
            audioInspected: false, autoPolished: false, issues: [] },
    }
  }
}

async function runComposeCutNode(
  deps: ExecuteDeps,
  task: StudioTask,
  signal: AbortSignal,
  input: NodeContext,
): Promise<NodeExecutionOutcome> {
  const runner = deps.compose
  if (!runner?.configured()) {
    throw new MediaProviderError(
      'STUDIO_PROVIDER_UNCONFIGURED',
      false,
      '多轨合成沙箱（FFmpeg）未配置，暂无法导出成片',
    )
  }
  deps.onProviderStart?.('compose')

  const editMode = parseComposeEditMode(input.node.config.editMode)
  const autoEditor = await maybeRunAutoEditorForCut(deps, task, signal, input, runner, editMode)
  const activeInput = autoEditor.input
  const initialPlan = await buildCutPlanForInput(deps, task.projectId, activeInput)

  const takeId = await createNodeTakeAndReserve(deps, task, {
    ownerKind: 'final',
    nodeId: activeInput.node.id,
    runId: activeInput.runId,
    provider: 'compose',
    model: 'ffmpeg',
    op: 'compose',
    request: initialPlan.request,
    prompt: null,
    estCredits: 0n,
  })

  await reportNodeProgress(
    deps.pool,
    task.projectId,
    activeInput.node.id,
    activeInput.runId,
    50,
    '正在 FFmpeg 多轨合成成片...',
  )

  const jobId = `wfc-${task.id}-e${task.epoch}`
  const qaJob = `wfq-${task.id}-e${task.epoch}`
  const cleanupJobs = [jobId, qaJob]
  try {
    const firstPass = await renderAndProbeCut(
      deps,
      runner,
      jobId,
      qaJob,
      signal,
      activeInput.userId,
      initialPlan,
    )
    const verified = await maybeVerifyAndPolishCut({
      deps,
      task,
      signal,
      input: activeInput,
      runner,
      editMode,
      plan: initialPlan,
      filmPath: firstPass.filmPath,
      qa: firstPass.qa,
      cleanupJobs,
    })
    const size = (await stat(verified.filmPath)).size
    const finalStored = await deps.blobs.put({
      userId: activeInput.userId,
      mime: 'video/mp4',
      maxBytes: size,
      source: createReadStream(verified.filmPath),
      ref: { kind: 'final', id: takeId },
    })
    let srtSha: string | null = null
    if (verified.plan.srt) {
      const buf = Buffer.from(verified.plan.srt, 'utf8')
      srtSha = (
        await deps.blobs.put({
          userId: activeInput.userId,
          mime: 'application/x-subrip',
          maxBytes: buf.length,
          source: buf,
          ref: { kind: 'final', id: takeId },
        })
      ).sha
    }
    const saved = activeInput.projectSettings.workflowTimeline as Partial<WorkflowTimeline> | undefined
    const revisionId = verified.polishedRevisionId ?? (saved?.composeNodeId === activeInput.node.id ? saved?.revisionId : undefined)
    const finalAvReview = verified.finalAvReview
      ? { ...verified.finalAvReview, takeId, blobSha: finalStored.sha, ...(revisionId ? { revisionId } : {}) }
      : undefined
    const qa = {
      ...verified.qa,
      audioExpected: Boolean(verified.plan.spec.voice?.length || verified.plan.spec.music ||
        verified.plan.spec.clips.some(c => c.hasAudio && verified.plan.request.keepVideoAudio)),
    }
    const outcome = cutOutcome(activeInput, verified.plan, takeId, finalStored.sha, srtSha, qa, {
      costCredits: autoEditor.costCredits + verified.costCredits,
      ...(autoEditor.editorReport ? { editorReport: autoEditor.editorReport } : {}),
      ...(finalAvReview ? { finalAvReview } : {}),
    })
    if (revisionId) outcome.outputData.revisionId = revisionId
    outcome.takeMeta = {
      ...outcome.takeMeta,
      ...(revisionId ? { revisionId } : {}),
      ...(finalAvReview ? { finalAvReview } : {}),
    }
    return outcome
  } finally {
    for (const id of cleanupJobs) {
      await runner.cleanup(id).catch(() => {
        /* ignore cleanup error */
      })
    }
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

async function runSpeechNode(
  deps: ExecuteDeps, task: StudioTask, signal: AbortSignal, ctx: NodeContext,
): Promise<NodeExecutionOutcome> {
  const { node, runId, userId, uid, projectSettings, inputs } = ctx
  const text = [inputs.text, str(node.config.text)].filter(Boolean).join('\n').trim()
  if (!text) {
    throw new MediaProviderError('INVALID_INPUT', false, '请填写配音台词或连接上游文本节点')
  }
  const channel = (str(node.config.channel) || 'minimax').toLowerCase()
  const preferCreative = channel === 'gemini' || channel === 'openai' || channel === 'edge'

  if (preferCreative) {
    const cap = deps.creative?.allowed(uid) ? deps.creative.capabilities(uid) : null
    return runCreativeNode(deps, task, signal, {
      node, runId, userId, uid, op: 'voice.tts', mediaKind: 'audio',
      ...speechRequest(node, text, channel, cap),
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
    ...(typeof node.config.speed === 'number' ? { speed: node.config.speed } : {}),
    ...(str(node.config.emotion) || str(node.config.style) ? { emotion: str(node.config.emotion) || str(node.config.style) } : {}),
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

function runMusicNode(
  deps: ExecuteDeps, task: StudioTask, signal: AbortSignal, ctx: NodeContext,
): Promise<NodeExecutionOutcome> {
  const { node, runId, userId, uid, projectSettings, inputs } = ctx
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
  return runCreativeNode(deps, task, signal, {
    node, runId, userId, uid, op: 'music.generate', mediaKind: 'audio',
    ...musicRequest(node, prompt, cap),
  })
}

async function runSfxNode(
  deps: ExecuteDeps, task: StudioTask, signal: AbortSignal, ctx: NodeContext,
): Promise<NodeExecutionOutcome> {
  const { node, runId, userId, uid, inputs } = ctx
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

async function runUpscaleNode(
  deps: ExecuteDeps, task: StudioTask, signal: AbortSignal, ctx: NodeContext,
): Promise<NodeExecutionOutcome> {
  const { node, runId, userId, uid, inputs } = ctx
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

async function runCaptionsNode(
  deps: ExecuteDeps, task: StudioTask, signal: AbortSignal, ctx: NodeContext,
): Promise<NodeExecutionOutcome> {
  const { node, runId, userId, uid, inputs } = ctx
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
  const source = await captionSource(f, deps, signal)
  return runCreativeNode(deps, task, signal, {
    node,
    runId,
    userId,
    uid,
    job: { kind: 'captions', sourceId: media.takeId ?? media.nodeId },
    source,
    sharedAudio: false,
    op: 'audio.stt',
    mediaKind: 'cues',
    progressLabel: '正在识别口播时间轴与字幕...',
    passthroughTakeId: media.takeId,
  })
}

async function dispatchWorkflowNode(
  deps: ExecuteDeps, task: StudioTask, signal: AbortSignal, ctx: NodeContext,
): Promise<NodeExecutionOutcome> {
  const { node, runId, userId, uid, projectSettings, inputs } = ctx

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

  if (node.kind === 'gen_image' || node.kind === 'gen_video') {
    const select = (op: MediaOp) => selectWorkflowProvider(deps.providers, { id: uid }, op, projectSettings, node.config)
    const request = node.kind === 'gen_image' ? imageRequest(ctx, select) : videoRequest(ctx, select)
    return runProviderMediaNode(deps, task, signal, { node, runId, userId, ...request })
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

  switch (node.kind) {
    case 'gen_tts': return runSpeechNode(deps, task, signal, ctx)
    case 'gen_music': return runMusicNode(deps, task, signal, ctx)
    case 'gen_sfx': return runSfxNode(deps, task, signal, ctx)
    case 'proc_upscale': return runUpscaleNode(deps, task, signal, ctx)
    case 'proc_extract_frame': return runExtractFrameNode(deps, task, signal, ctx)
    case 'proc_stt': return runCaptionsNode(deps, task, signal, ctx)
    case 'qa_inspect': return runQaInspectNode(deps, task, signal, ctx)
    default: return runComposeCutNode(deps, task, signal, ctx)
  }
}

async function triggerNextWave(
  c: PoolClient,
  deps: ExecuteDeps,
  projectId: string,
  userId: string,
  projectSettings: Record<string, unknown>,
  aspect: string,
  runId: string,
  cascadeIds: readonly string[],
): Promise<string[]> {
  if (cascadeIds.length === 0) return []
  const [nodesRes, edgesRes] = await Promise.all([
    c.query<NodeDbRow>('SELECT * FROM studio_workflow_nodes WHERE project_id = $1', [projectId]),
    c.query<EdgeDbRow>('SELECT * FROM studio_workflow_edges WHERE project_id = $1 ORDER BY created_at, id', [projectId]),
  ])
  const nodeById = new Map(nodesRes.rows.map((r) => [r.id, mapNodeRow(r)]))
  const edges = edgesRes.rows.map(mapEdgeRow)
  const cascadeSet = new Set(cascadeIds)
  const triggered: string[] = []
  const blockedCuts: string[] = []
  const resolveSettings = await settingsForWave(c, projectId, projectSettings,
    [...nodeById.values()].filter(n => n.status === 'queued' && cascadeSet.has(n.id) && n.kind === 'compose_cut'))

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
    if (cand.kind === 'compose_cut') {
      const scoped = resolveSettings(cand.id)
      try {
        payload.inputsKey = cutIdentity(cand,[...nodeById.values()],edges,scoped,aspect)
      } catch (error) {
        if (!(error instanceof HttpError)) throw error
        // A manual rewire while the last upstream was rendering must not undo
        // that successfully completed take or enqueue an unintended branch.
        blockedCuts.push(cand.id)
        continue
      }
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
  if (blockedCuts.length) {
    await c.query(
      `UPDATE studio_workflow_nodes SET status='idle', stale=TRUE, progress_label='请重新选择候选版本'
       WHERE project_id=$1 AND id=ANY($2::uuid[]) AND status='queued'`,
      [projectId, blockedCuts],
    )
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

  const compose = node.kind === 'compose_cut'
  const settings = compose ? await forCut(deps.pool, task.projectId, project.settings, nodeId) : project.settings
  const inputKey = compose ? cutIdentity(node,nodes,edges,settings,project.aspect,pl.exportVariant) : undefined
  if (pl.inputsKey && pl.inputsKey !== inputKey) {
    throw new MediaProviderError('STUDIO_REVISION_CHANGED', false, '合成输入已变化，未将新素材代入旧任务。请核对后重新合成。')
  }
  const render = renderOptions(node,settings,pl.exportVariant)
  if (compose) {
    const byId = new Map(nodes.map(n => [n.id, n]))
    const uploads = await resolveCutUploads(deps.pool, task.projectId, project.user_id,
      byId, cutSourceRefs(nodeId, render.settings, edges), pl)
    // Request-local projection only, after fingerprinting the persistent graph.
    for (const [id, row] of uploads) {
      const source = byId.get(id)!
      source.outputData = { ...source.outputData, blobSha: row.blob_sha, mime: row.mime }
    }
  }
  await reportNodeProgress(deps.pool, task.projectId, nodeId, runId, 15, compose ? '正在准备合成素材...' : '正在调用模型...')
  const inputs = await collectUpstreamInputs(deps.pool, task.projectId, nodeId, nodes, edges)

  const outcome = await dispatchWorkflowNode(deps, task, signal, {
    node: render.node,
    runId,
    userId: BigInt(project.user_id),
    uid: project.user_id,
    projectTitle: project.title,
    projectBrief: project.brief,
    projectTargetSec: project.target_sec,
    projectAspect: project.aspect,
    projectSettings: render.settings,
    headRevisionId: (project.settings.workflowTimeline as WorkflowTimeline | undefined)?.revisionId ?? null,
    nodes,
    edges,
    inputs,
  })

  await withLease(deps.pool, task, async (c) => {
    const locked = await c.query<{settings:Record<string,unknown>; aspect:string}>(
      'SELECT settings, aspect FROM studio_projects WHERE id = $1 FOR UPDATE', [task.projectId])
    let detached = false
    if (compose && locked.rows[0]) {
      const live = await new StudioWorkflowStore(deps.pool).loadTopology(c,task.projectId)
      const target = live.nodes.find(n => n.id === nodeId)
      const current = await forCut(c,task.projectId,locked.rows[0].settings,nodeId)
      const currentTL = current.workflowTimeline as WorkflowTimeline | undefined
      const originalTL = settings.workflowTimeline as WorkflowTimeline | undefined
      const updatedByThisTask = outcome.outputData.revisionId && outcome.outputData.revisionId === currentTL?.revisionId
      // Auto-polish can itself publish a new revision. Compare all other
      // inputs against the frozen take set before adopting this result.
      const compare = updatedByThisTask ? {...current,workflowTimeline:originalTL} : current
      detached = !target || target.activeTakeId !== node.activeTakeId
      if (target && !detached) {
        try {
          detached = inputKey !== cutIdentity(target,live.nodes,live.edges,compare,locked.rows[0].aspect,pl.exportVariant)
        } catch (error) {
          if (!(error instanceof HttpError)) throw error
          detached = true
        }
      }
      if (outcome.takeMeta) {
        if (detached) outcome.takeMeta.detached = true
        else if (!updatedByThisTask || currentTL?.revisionId === originalTL?.revisionId) {
          outcome.takeMeta.inputsKey = inputKey
        }
      }
    }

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

    if (detached) {
      // The media remains a playable historical take. It cannot mark the new
      // graph done or silently replace a user's restored selection.
      await c.query(
        `UPDATE studio_workflow_nodes SET status=CASE WHEN active_take_id IS NULL THEN 'idle' ELSE 'succeeded' END,
          stale=TRUE,progress_label='原版本已生成，当前剪辑有更新',updated_at=NOW()
          WHERE project_id=$1 AND id=$2 AND status IN ('queued','running')`,[task.projectId,nodeId])
      await appendStudioEvent(c,task.projectId,'workflow.cut_archived',{nodeId,runId,takeId:outcome.takeId})
      await finishStudioTask(c,task,{status:'done'})
      return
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
      locked.rows[0]?.settings ?? project.settings ?? {},
      locked.rows[0]?.aspect ?? project.aspect,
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
