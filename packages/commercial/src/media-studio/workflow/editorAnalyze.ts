// Layer 1 media signal & visual-review preparation for the Master-resident Studio Editor Agent.
// Zero circular dependencies: never imports editorAgent.ts, runner.ts, or directorStream.ts.

import { randomUUID } from 'node:crypto'
import { copyFile, readFile } from 'node:fs/promises'
import { join } from 'node:path'
import { createLimitRegistry, type LimitTier } from '@openclaude/kernel'
import type { Pool } from 'pg'

import type { StudioBlobStore } from '../blobs.js'
import {
  type AudioEnvelopeAnalysis, type BeatAnalysis, type VideoCutAnalysis,
  analyzeAudioEnvelope, detectAudioBeats, parseSceneDetectStderr,
} from '../compose/analyze.js'
import type { ComposeRunnerLike } from '../orchestrator/compose.js'
import {
  type WorkflowEdge, type WorkflowGraphView, type WorkflowNode, type WorkflowNodeKind,
  orderCompositionEdges,
} from './types.js'
import {
  type PreparedVideoReviewMedia, type VideoReviewMode,
  buildVideoReviewGuidance, prepareVideoReviewMedia,
} from './videoReviewPrep.js'

const editorLimits = createLimitRegistry()
function reg(id: string, value: number, unit: string, tier: LimitTier, rationale: string): number {
  editorLimits.register({ id, value, unit, tier, rationale, onHit: 'truncate_with_ref', domain: 'commercial.media_studio', owner: 'commercial-studio' })
  return editorLimits.resolve(id)
}

export const EDITOR_MAX_ANALYZED_CLIPS = reg('editor_agent.max_analyzed_clips', 12, 'clips', 'L2_budget', 'Cap video clips analyzed in FFmpeg sandbox per editor agent run.')
export const EDITOR_MAX_ANALYZED_AUDIO = reg('editor_agent.max_analyzed_audio', 12, 'tracks', 'L2_budget', 'Cap audio tracks analyzed in FFmpeg sandbox per editor agent run.')
export const EDITOR_MAX_REVIEW_CLIPS = reg('editor_agent.max_review_clips', 2, 'clips', 'L2_budget', 'Cap candidate clips attempted for multimodal visual/audio review.')

const ANALYSIS_BATCH_SIZE = 3
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i
const AUDIO_EXT: Record<string, string> = {
  'audio/mpeg': 'mp3', 'audio/wav': 'wav', 'audio/x-wav': 'wav',
  'audio/ogg': 'ogg', 'audio/flac': 'flac', 'audio/mp4': 'm4a', 'audio/aac': 'aac',
}

export interface EditorClipCandidate {
  nodeId: string; originNodeId?: string; nodeKind: WorkflowNodeKind; label: string
  takeId?: string; blobSha: string; mime: string; durationSec: number
  hasAudio?: boolean; prompt?: string; videoAnalysis?: VideoCutAnalysis; audioEnvelope?: AudioEnvelopeAnalysis
}

export interface EditorAudioCandidate {
  nodeId: string; originNodeId?: string; nodeKind: WorkflowNodeKind; kind: 'voice' | 'music' | 'sfx'
  label: string; takeId?: string; blobSha: string; mime: string; durationSec: number
  text?: string; envelope?: AudioEnvelopeAnalysis; beats?: BeatAnalysis
}

export interface EditorExistingFinalCut {
  takeId?: string; blobSha: string; mime: string; durationSec: number; label: string
}

export interface EditorProjectAnalysis {
  composeNodeId: string; clips: EditorClipCandidate[]; audioTracks: EditorAudioCandidate[]
  existingFinalCut?: EditorExistingFinalCut; warnings: string[]; analyzedClipCount: number; analyzedAudioCount: number
}

export interface EditorVisualReview {
  source: 'existing_final_cut' | 'key_clip'; label: string; nodeId?: string; durationSec: number
  mode: VideoReviewMode; hasAudio: boolean; sampledPoints: number; guidance: string
  reference?: { nodeId: string; timesSec: number[] }
  audioDurationSec?: number; videoDurationSec?: number
  image?: { mediaType: 'image/jpeg'; data: string }; media?: PreparedVideoReviewMedia['media']
}

interface TakeRow { id: string; blob_sha: string | null; mime: string | null; meta: Record<string, unknown> | null; version: number }
interface AssetRow { id: string; name: string; blob_sha: string | null; mime: string | null }
interface TracedEntry { edge: WorkflowEdge; chain: WorkflowNode[]; origin?: WorkflowNode }

const str = (v: unknown): string => (typeof v === 'string' ? v.trim() : '')
const round2 = (n: number): number => Math.round(n * 100) / 100
const isAbort = (err: unknown, signal?: AbortSignal): boolean =>
  Boolean(signal?.aborted || (err instanceof Error && err.name === 'AbortError'))

/** ComposeRunner enforces `/^[a-z0-9][a-z0-9-]{7,63}$/`. */
function makeJobId(prefix: string, suffix: string): string {
  const head = prefix.toLowerCase().replace(/[^a-z0-9-]/g, '').slice(0, 24) || 'eda'
  const tail = suffix.toLowerCase().replace(/[^a-z0-9-]/g, '').slice(0, 12) || '0'
  const id = `${head}-${tail}`
  return id.length >= 8 ? id.slice(0, 63) : `${id}-00000000`.slice(0, 8)
}

function inferAudioKind(node: WorkflowNode): 'voice' | 'music' | 'sfx' {
  if (node.kind === 'gen_music' || node.kind === 'source_music') return 'music'
  if (node.kind === 'gen_sfx') return 'sfx'
  if (node.kind === 'gen_tts') return 'voice'
  const hint = `${str(node.config.role)} ${node.label}`.toLowerCase()
  if (/music|bgm|配乐|背景音|曲/.test(hint)) return 'music'
  if (/sfx|ambient|音效|环境音/.test(hint)) return 'sfx'
  return 'voice'
}

function tracePassthrough(
  startId: string,
  mediaKind: 'video' | 'audio',
  nodeById: ReadonlyMap<string, WorkflowNode>,
  incomingByTarget: ReadonlyMap<string, WorkflowEdge[]>,
): { origin?: WorkflowNode; chain: WorkflowNode[] } {
  const chain: WorkflowNode[] = []
  const visited = new Set<string>()
  let curId: string | undefined = startId
  while (curId && !visited.has(curId)) {
    visited.add(curId)
    const node = nodeById.get(curId)
    if (!node) break
    chain.push(node)
    const isCompare = node.kind === 'compare_select'
    const isVideoPass = mediaKind === 'video' && (node.kind === 'qa_inspect' || node.kind === 'proc_upscale')
    if (!isCompare && !isVideoPass) break
    const incoming: WorkflowEdge[] = incomingByTarget.get(curId) ?? []
    const port = isCompare ? str(node.outputData?.selectedSlot) || str(node.config.selectedSlot) || 'in_a' : 'video'
    const edge: WorkflowEdge | undefined = incoming.find((e) => e.targetPort === port) ?? incoming[0]
    if (!edge) break
    curId = edge.sourceNodeId
  }
  return { origin: chain.at(-1), chain }
}

function readDurationSec(take: TakeRow | undefined, chain: readonly WorkflowNode[], fallbackSec: number): number {
  const takeMs = Number(take?.meta?.durationMs)
  if (Number.isFinite(takeMs) && takeMs > 0) return round2(takeMs / 1000)
  for (const node of chain) {
    const outMs = Number(node.outputData?.durationMs)
    if (Number.isFinite(outMs) && outMs > 0) return round2(outMs / 1000)
    const cfgSec = Number(node.config.durationSec ?? node.config.seconds)
    if (Number.isFinite(cfgSec) && cfgSec > 0) return round2(cfgSec)
  }
  return fallbackSec
}

function readHasAudio(take: TakeRow | undefined, chain: readonly WorkflowNode[]): boolean | undefined {
  const takeQa = take?.meta?.qa as Record<string, unknown> | undefined
  if (typeof takeQa?.hasAudio === 'boolean') return takeQa.hasAudio
  for (const node of chain) {
    const outQa = node.outputData?.qa as Record<string, unknown> | undefined
    if (typeof outQa?.hasAudio === 'boolean') return outQa.hasAudio
    if (typeof node.outputData?.hasAudio === 'boolean') return node.outputData.hasAudio
  }
  return undefined
}

function resolveChainMedia(
  chain: readonly WorkflowNode[],
  takeById: ReadonlyMap<string, TakeRow>,
  assetById: ReadonlyMap<string, AssetRow>,
): { take?: TakeRow; blobSha: string; mime: string } {
  for (const node of chain) {
    const take = node.activeTakeId ? takeById.get(node.activeTakeId) : undefined
    if (take?.blob_sha) return { take, blobSha: take.blob_sha, mime: take.mime ?? str(node.outputData?.mime) }
    const directSha = str(node.outputData?.blobSha) || str(node.config.blobSha)
    if (directSha) return { take, blobSha: directSha, mime: str(node.outputData?.mime) }
    const asset = str(node.config.assetId) ? assetById.get(str(node.config.assetId)) : undefined
    if (asset?.blob_sha) return { take, blobSha: asset.blob_sha, mime: asset.mime ?? str(node.outputData?.mime) }
  }
  return { blobSha: '', mime: '' }
}

export async function collectComposeCandidates(args: {
  pool: Pool
  projectId: string
  userId: string
  graph: Pick<WorkflowGraphView, 'nodes' | 'edges'>
  composeNodeId: string
}): Promise<{
  clips: EditorClipCandidate[]
  audioTracks: EditorAudioCandidate[]
  existingFinalCut?: EditorExistingFinalCut
  warnings: string[]
}> {
  const nodeById = new Map(args.graph.nodes.map((n) => [n.id, n]))
  const incomingByTarget = new Map<string, WorkflowEdge[]>()
  for (const e of orderCompositionEdges(args.graph.nodes, args.graph.edges)) {
    const list = incomingByTarget.get(e.targetNodeId)
    if (list) list.push(e)
    else incomingByTarget.set(e.targetNodeId, [e])
  }

  const composeNode = nodeById.get(args.composeNodeId)
  const videoEntries: TracedEntry[] = []
  const audioEntries: TracedEntry[] = []
  const takeIds = new Set<string>()
  const assetIds = new Set<string>()
  if (composeNode?.activeTakeId && UUID_RE.test(composeNode.activeTakeId)) takeIds.add(composeNode.activeTakeId)

  for (const edge of incomingByTarget.get(args.composeNodeId) ?? []) {
    if (edge.targetPort !== 'video' && edge.targetPort !== 'audio') continue
    const traced = tracePassthrough(edge.sourceNodeId, edge.targetPort, nodeById, incomingByTarget)
    if (traced.chain.length === 0) continue
    for (const node of traced.chain) {
      if (node.activeTakeId && UUID_RE.test(node.activeTakeId)) takeIds.add(node.activeTakeId)
      const assetId = str(node.config.assetId)
      if (assetId && UUID_RE.test(assetId)) assetIds.add(assetId)
    }
    ;(edge.targetPort === 'video' ? videoEntries : audioEntries).push({ edge, ...traced })
  }

  const [takeRows, assetRows] = await Promise.all([
    takeIds.size > 0
      ? args.pool.query<TakeRow>(
          'SELECT t.id::text AS id, t.blob_sha, b.mime, t.meta, t.version FROM studio_takes t LEFT JOIN studio_blobs b ON b.sha256 = t.blob_sha WHERE t.project_id = $1 AND t.id = ANY($2::uuid[])',
          [args.projectId, [...takeIds]],
        )
      : Promise.resolve({ rows: [] as TakeRow[] }),
    assetIds.size > 0
      ? args.pool.query<AssetRow>(
          'SELECT a.id::text AS id, a.name, a.blob_sha, b.mime FROM studio_assets a LEFT JOIN studio_blobs b ON b.sha256 = a.blob_sha WHERE a.project_id = $1 AND a.user_id = $2 AND a.id = ANY($3::uuid[])',
          [args.projectId, args.userId, [...assetIds]],
        )
      : Promise.resolve({ rows: [] as AssetRow[] }),
  ])
  const takeById = new Map(takeRows.rows.map((r) => [r.id, r]))
  const assetById = new Map(assetRows.rows.map((r) => [r.id, r]))

  const warnings: string[] = []
  const clips: EditorClipCandidate[] = []
  for (const { edge, chain, origin } of videoEntries) {
    const direct = chain[0]!
    const media = resolveChainMedia(chain, takeById, assetById)
    if (!media.blobSha) { warnings.push(`视频节点「${direct.label}」尚无已生成产物，已跳过。`); continue }
    const prompt = str(origin?.config.prompt) || str(direct.config.prompt) || undefined
    const hasAudio = readHasAudio(media.take, chain)
    const takeId = media.take?.id ?? direct.activeTakeId ?? undefined
    clips.push({
      nodeId: edge.sourceNodeId, nodeKind: origin?.kind ?? direct.kind, label: origin?.label || direct.label,
      blobSha: media.blobSha, mime: media.mime || 'video/mp4', durationSec: readDurationSec(media.take, chain, 5),
      ...(origin && origin.id !== edge.sourceNodeId ? { originNodeId: origin.id } : {}),
      ...(takeId ? { takeId } : {}), ...(hasAudio !== undefined ? { hasAudio } : {}),
      ...(prompt ? { prompt: prompt.slice(0, 240) } : {}),
    })
  }

  const audioTracks: EditorAudioCandidate[] = []
  for (const { edge, chain, origin } of audioEntries) {
    const direct = chain[0]!
    const media = resolveChainMedia(chain, takeById, assetById)
    if (!media.blobSha) { warnings.push(`音频节点「${direct.label}」尚无已生成产物，已跳过。`); continue }
    const text = str(origin?.outputData?.text) || str(origin?.config.text) || str(direct.outputData?.text) || str(direct.config.text) || undefined
    const takeId = media.take?.id ?? direct.activeTakeId ?? undefined
    audioTracks.push({
      nodeId: edge.sourceNodeId, nodeKind: origin?.kind ?? direct.kind, kind: inferAudioKind(origin ?? direct),
      label: origin?.label || direct.label, blobSha: media.blobSha, mime: media.mime || 'audio/mpeg',
      durationSec: readDurationSec(media.take, chain, 5),
      ...(origin && origin.id !== edge.sourceNodeId ? { originNodeId: origin.id } : {}),
      ...(takeId ? { takeId } : {}), ...(text ? { text: text.slice(0, 240) } : {}),
    })
  }

  let finalTake = composeNode?.activeTakeId ? takeById.get(composeNode.activeTakeId) : undefined
  if (!finalTake?.blob_sha && UUID_RE.test(args.composeNodeId)) {
    const latest = await args.pool.query<TakeRow>(
      `SELECT t.id::text AS id, t.blob_sha, b.mime, t.meta, t.version FROM studio_takes t LEFT JOIN studio_blobs b ON b.sha256 = t.blob_sha
        WHERE t.project_id = $1 AND t.owner_id = $2 AND t.owner_kind = 'final' AND t.status = 'succeeded' AND t.blob_sha IS NOT NULL
        ORDER BY t.version DESC LIMIT 1`,
      [args.projectId, args.composeNodeId],
    )
    finalTake = latest.rows[0]
  }
  const finalSha = finalTake?.blob_sha || str(composeNode?.outputData?.blobSha)
  let existingFinalCut: EditorExistingFinalCut | undefined
  if (finalSha) {
    const durMs = Number(finalTake?.meta?.durationMs ?? composeNode?.outputData?.durationMs)
    const fallbackTotal = clips.reduce((s, c) => s + c.durationSec, 0) || 10
    existingFinalCut = {
      ...(finalTake?.id ? { takeId: finalTake.id } : {}),
      blobSha: finalSha,
      mime: finalTake?.mime || 'video/mp4',
      durationSec: Number.isFinite(durMs) && durMs > 0 ? round2(durMs / 1000) : round2(fallbackTotal),
      label: finalTake ? `${composeNode?.label || '成片'} v${finalTake.version}` : composeNode?.label || '上一版成片',
    }
  }
  return { clips, audioTracks, ...(existingFinalCut ? { existingFinalCut } : {}), warnings }
}

const openBlob = async (blobs: StudioBlobStore, userId: bigint, sha: string) =>
  (await blobs.open(userId, sha)) ?? blobs.openCatalog(sha)

function parseProbeMetadata(stdoutJson: unknown): { durationSec: number | null; hasAudio: boolean } {
  if (!stdoutJson || typeof stdoutJson !== 'object') return { durationSec: null, hasAudio: false }
  const obj = stdoutJson as { format?: { duration?: unknown }; streams?: Array<{ codec_type?: unknown; duration?: unknown }> }
  const streams = Array.isArray(obj.streams) ? obj.streams : []
  const hasAudio = streams.some((s) => s?.codec_type === 'audio')
  for (const raw of [streams.find((s) => s?.codec_type === 'video')?.duration, obj.format?.duration, streams.find((s) => s?.codec_type === 'audio')?.duration]) {
    const n = Number(raw)
    if (Number.isFinite(n) && n > 0) return { durationSec: round2(n), hasAudio }
  }
  return { durationSec: null, hasAudio }
}

async function mapBatched<T>(items: readonly T[], cap: number, worker: (item: T, idx: number) => Promise<T>, signal?: AbortSignal): Promise<T[]> {
  const out = [...items]
  for (let i = 0; i < cap; i += ANALYSIS_BATCH_SIZE) {
    signal?.throwIfAborted()
    const chunk = out.slice(i, Math.min(cap, i + ANALYSIS_BATCH_SIZE))
    const done = await Promise.all(chunk.map((item, off) => worker(item, i + off)))
    for (let j = 0; j < done.length; j++) out[i + j] = done[j]!
  }
  return out
}

async function analyzeClip(
  clip: EditorClipCandidate, blobs: StudioBlobStore, compose: ComposeRunnerLike,
  userId: bigint, jobId: string, warnings: string[], signal?: AbortSignal,
): Promise<EditorClipCandidate> {
  const file = await openBlob(blobs, userId, clip.blobSha)
  if (!file) {
    warnings.push(`视频「${clip.label}」文件不可访问，跳过信号测量。`)
    return clip
  }
  try {
    const { inDir } = await compose.prepare(jobId)
    await copyFile(file.path, join(inDir, 'clip.mp4'))
    const probe = await compose.run(jobId, { op: 'probe', file: 'clip.mp4' }, signal)
    const meta = parseProbeMetadata(probe.stdoutJson)
    const durationSec = meta.durationSec ?? clip.durationSec
    const scene = await compose.run(jobId, { op: 'scene_detect', file: 'clip.mp4', maxDurationSec: Math.min(600, Math.max(1, Math.ceil(durationSec) + 1)) }, signal)
    const videoAnalysis = parseSceneDetectStderr(scene.stderrText ?? '', durationSec)
    let audioEnvelope: AudioEnvelopeAnalysis | undefined
    if (meta.hasAudio) {
      try {
        const pcmOut = await compose.run(jobId, { op: 'waveform_pcm', file: 'clip.mp4' }, signal)
        const pcmItem = pcmOut.outputs.find((o) => o.name === 'pcm.raw')
        if (pcmItem) audioEnvelope = analyzeAudioEnvelope(await readFile(pcmItem.path), durationSec)
      } catch (err) {
        if (isAbort(err, signal)) throw err
      }
    }
    return { ...clip, durationSec, hasAudio: meta.hasAudio, videoAnalysis, ...(audioEnvelope ? { audioEnvelope } : {}) }
  } catch (err) {
    if (isAbort(err, signal)) throw err
    warnings.push(`视频「${clip.label}」信号分析降级：${err instanceof Error ? err.message : String(err)}`)
    return clip
  } finally {
    await compose.cleanup(jobId).catch(() => {})
  }
}

async function analyzeAudio(
  track: EditorAudioCandidate, blobs: StudioBlobStore, compose: ComposeRunnerLike,
  userId: bigint, jobId: string, warnings: string[], signal?: AbortSignal,
): Promise<EditorAudioCandidate> {
  const file = await openBlob(blobs, userId, track.blobSha)
  if (!file) {
    warnings.push(`音轨「${track.label}」文件不可访问，跳过波形分析。`)
    return track
  }
  const fileName = `audio.${AUDIO_EXT[file.mime] ?? AUDIO_EXT[track.mime] ?? 'mp3'}`
  try {
    const { inDir } = await compose.prepare(jobId)
    await copyFile(file.path, join(inDir, fileName))
    const probe = await compose.run(jobId, { op: 'probe', file: fileName }, signal)
    const durationSec = parseProbeMetadata(probe.stdoutJson).durationSec ?? track.durationSec
    const pcmOut = await compose.run(jobId, { op: 'waveform_pcm', file: fileName }, signal)
    const pcmItem = pcmOut.outputs.find((o) => o.name === 'pcm.raw')
    if (!pcmItem) return { ...track, durationSec }
    const pcm = await readFile(pcmItem.path)
    const envelope = analyzeAudioEnvelope(pcm, durationSec)
    const beats = track.kind === 'music' ? detectAudioBeats(pcm, durationSec) : undefined
    return { ...track, durationSec, envelope, ...(beats ? { beats } : {}) }
  } catch (err) {
    if (isAbort(err, signal)) throw err
    warnings.push(`音轨「${track.label}」波形分析降级：${err instanceof Error ? err.message : String(err)}`)
    return track
  } finally {
    await compose.cleanup(jobId).catch(() => {})
  }
}

export async function analyzeEditorInputs(args: {
  blobs: StudioBlobStore; compose: ComposeRunnerLike; userId: bigint; composeNodeId: string
  clips: readonly EditorClipCandidate[]; audioTracks: readonly EditorAudioCandidate[]
  existingFinalCut?: EditorExistingFinalCut; warnings?: readonly string[]; signal?: AbortSignal
}): Promise<EditorProjectAnalysis> {
  const warnings = [...(args.warnings ?? [])]
  const prefix = `eda-${randomUUID().replace(/-/g, '').slice(0, 10)}`
  const clipCap = Math.min(args.clips.length, EDITOR_MAX_ANALYZED_CLIPS)
  const audioCap = Math.min(args.audioTracks.length, EDITOR_MAX_ANALYZED_AUDIO)
  if (args.clips.length > clipCap) warnings.push(`视频片段超过 ${clipCap} 段，仅对前 ${clipCap} 段执行 FFmpeg 深度信号测量。`)
  if (args.audioTracks.length > audioCap) warnings.push(`音频轨超过 ${audioCap} 条，仅对前 ${audioCap} 条执行波形与节拍分析。`)

  const clips = await mapBatched(args.clips, clipCap, (c, i) => analyzeClip(c, args.blobs, args.compose, args.userId, makeJobId(prefix, `v${i}`), warnings, args.signal), args.signal)
  const audioTracks = await mapBatched(args.audioTracks, audioCap, (a, i) => analyzeAudio(a, args.blobs, args.compose, args.userId, makeJobId(prefix, `a${i}`), warnings, args.signal), args.signal)
  return {
    composeNodeId: args.composeNodeId,
    clips,
    audioTracks,
    ...(args.existingFinalCut ? { existingFinalCut: args.existingFinalCut } : {}),
    warnings,
    analyzedClipCount: clipCap,
    analyzedAudioCount: audioCap,
  }
}

// The model accepts one timed stream. Reuse that request to show head/middle/tail
// frames from another clip, without misattributing its audio to the reference.
async function prepareReference(
  clip: EditorClipCandidate,
  args: Pick<Parameters<typeof prepareEditorVisualReview>[0], 'blobs' | 'compose' | 'userId' | 'signal'>,
) {
  const jobId = makeJobId(`edr-${randomUUID().slice(0, 8)}`, 'ref')
  try {
    const file = await openBlob(args.blobs, args.userId, clip.blobSha)
    if (!file) return
    const { inDir } = await args.compose.prepare(jobId)
    await copyFile(file.path, join(inDir, 'clip.mp4'))
    const timesSec = [0.02, 0.5, 0.98].map(p => round2(clip.durationSec * p))
    const { outputs } = await args.compose.run(jobId, { op: 'frames', file: 'clip.mp4', times: timesSec }, args.signal)
    const buffers = await Promise.all(timesSec.map((_, i) => {
      const f = outputs.find(o => o.name === `frame-${i}.png`)
      if (!f) throw new Error('missing frame')
      return readFile(f.path)
    }))
    return { buffers, nodeId: clip.nodeId, timesSec }
  } catch (err) {
    if (isAbort(err, args.signal)) throw err
    return
  } finally {
    await args.compose.cleanup(jobId).catch(() => {})
  }
}

function riskSec(clip: EditorClipCandidate) {
  const signal = clip.videoAnalysis
  if (!signal) return 0
  return [...signal.blackRanges, ...signal.freezeRanges].reduce(
    (sum, range) => sum + Math.max(0, range.endSec - range.startSec), 0,
  )
}

export async function prepareEditorVisualReview(args: {
  blobs: StudioBlobStore; compose: ComposeRunnerLike; userId: bigint; modelId: string
  clips: readonly EditorClipCandidate[]; existingFinalCut?: EditorExistingFinalCut; signal?: AbortSignal
}): Promise<EditorVisualReview | null> {
  const targets: Array<{ source: 'existing_final_cut' | 'key_clip'; label: string; nodeId?: string; blobSha: string; durationSec: number }> = []
  if (args.existingFinalCut) {
    targets.push({ source: 'existing_final_cut', label: args.existingFinalCut.label, blobSha: args.existingFinalCut.blobSha, durationSec: args.existingFinalCut.durationSec })
  }
  // Prefer a measured problem area over the longest clip. For tied scores
  // preserve the opening shot, with the last shot as its visual counterpart.
  const ranked = [...args.clips].sort((a, b) => riskSec(b) - riskSec(a))
  if (!targets.length && ranked[0]) {
    targets.push({ source: 'key_clip', ...ranked[0] })
  }
  const other = ranked.filter(c => c.blobSha !== targets[0]?.blobSha)
  const secondary = other[0] && riskSec(other[0]) > 0 ? other[0] : other.at(-1)
  if (secondary && EDITOR_MAX_REVIEW_CLIPS > targets.length) {
    targets.push({ source: 'key_clip', ...secondary })
  }
  for (const [idx, t] of targets.entries()) {
    args.signal?.throwIfAborted()
    try {
      const file = await openBlob(args.blobs, args.userId, t.blobSha)
      if (!file) continue
      const ref = idx === 0 && secondary && targets.length > 1 ? await prepareReference(secondary, args) : undefined
      args.signal?.throwIfAborted()
      const prepared = await prepareVideoReviewMedia({
        compose: args.compose, videoPath: file.path, durationSec: t.durationSec, modelId: args.modelId,
        refBuffers: ref?.buffers,
        jobIdPrefix: `edr-${randomUUID().replace(/-/g, '').slice(0, 8)}-${idx}`, signal: args.signal,
      })
      return {
        source: t.source, label: t.label, ...(t.nodeId ? { nodeId: t.nodeId } : {}), durationSec: t.durationSec,
        mode: prepared.mode, hasAudio: prepared.hasAudio, sampledPoints: prepared.sampledPoints,
        audioDurationSec: prepared.audioDurationSec, videoDurationSec: prepared.videoDurationSec,
        ...(ref ? { reference: { nodeId: ref.nodeId, timesSec: ref.timesSec } } : {}),
        ...(prepared.image ? { image: prepared.image } : {}), ...(prepared.media ? { media: prepared.media } : {}),
        guidance: [
          buildVideoReviewGuidance(prepared.mode, prepared.hasAudio, 0, prepared),
          ref ? `R1–R3 仅为另一个镜头（nodeId=${ref.nodeId}）的抽样画面，源时间 ${ref.timesSec.join('/')} 秒，未附该镜原声。请检查跨镜一致性。` : '',
        ].filter(Boolean).join('\n'),
      }
    } catch (err) {
      if (isAbort(err, args.signal)) throw err
    }
  }
  return null
}
