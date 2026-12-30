import { randomUUID } from 'node:crypto'
import type { Pool } from 'pg'

import type { GrokRunner } from '../../grok/visionProxy.js'
import type { StudioBlobStore } from '../blobs.js'
import type { ComposeRunnerLike } from '../orchestrator/compose.js'
import { grokCharged } from '../providers/charges.js'
import type { StudioWorkflowStore } from './store.js'
import type { WorkflowNode } from './types.js'
import {
  type VideoReviewMode,
  buildVideoReviewGuidance,
  prepareVideoReviewMedia,
  probeVideoDurationSec,
} from './videoReviewPrep.js'

export interface RunDirectorVideoInspectArgs {
  pool: Pool
  store: StudioWorkflowStore
  blobs?: StudioBlobStore
  compose?: ComposeRunnerLike
  grok?: GrokRunner
  userId: string
  projectId: string
  directorModel: string
  nodeId?: string
  takeId?: string
  assetId?: string
  focus?: string
  aliasToId?: ReadonlyMap<string, string>
  requestId?: string
  signal?: AbortSignal
}

export interface RunDirectorVideoInspectResult {
  ok: boolean
  summary: string
  detail?: string
  targetNodeIds?: string[]
  data?: Record<string, unknown>
  costCredits: bigint
}

interface ResolvedVideoTarget {
  blobSha: string
  label: string
  durationSec: number | null
  nodeId?: string
  takeId?: string
  assetId?: string
}

interface ParsedVideoInspect {
  verdict: 'pass' | 'needs_trim' | 'needs_redo'
  score: number
  summary: string
  visualIssues: string[]
  headTailIssues: string[]
  audioIssues: string[]
  suggestedTrim?: { inSec?: number; outSec?: number }
  fixPlan: string[]
}

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i

function round2(n: number): number {
  return Math.round(n * 100) / 100
}

function buildLocalAliasMap(nodes: readonly Pick<WorkflowNode, 'id'>[]): Map<string, string> {
  const m = new Map<string, string>()
  for (let i = 0; i < nodes.length; i++) m.set(`n${i + 1}`, nodes[i]!.id)
  return m
}

function resolveNodeUuid(
  raw: string,
  aliasToId: ReadonlyMap<string, string>,
): string | undefined {
  const trimmed = raw.trim()
  if (!trimmed) return undefined
  const fromAlias = aliasToId.get(trimmed) ?? aliasToId.get(trimmed.toLowerCase())
  if (fromAlias) return fromAlias
  return UUID_RE.test(trimmed) ? trimmed.toLowerCase() : undefined
}

async function resolveTargetByTake(
  pool: Pool,
  projectId: string,
  userId: string,
  takeId: string,
): Promise<ResolvedVideoTarget | { error: string }> {
  if (!UUID_RE.test(takeId)) return { error: '无效的 takeId（必须为 UUID）。' }
  const r = await pool.query<{
    id: string
    blob_sha: string | null
    duration_ms: number | null
    version: number
    owner_kind: string
  }>(
    `SELECT t.id::text AS id, t.blob_sha, (t.meta->>'durationMs')::float8 AS duration_ms,
            t.version, t.owner_kind
       FROM studio_takes t
       JOIN studio_projects p ON p.id = t.project_id
      WHERE t.id = $1 AND t.project_id = $2 AND p.user_id = $3 AND p.deleted_at IS NULL`,
    [takeId, projectId, userId],
  )
  const row = r.rows[0]
  if (!row) return { error: '未找到属于当前项目的该候选版本（takeId 不存在或无权限访问）。' }
  if (!row.blob_sha) return { error: '该候选版本尚无可用的视频文件。' }
  return {
    blobSha: row.blob_sha,
    label: `候选版本 v${row.version} (${row.id.slice(0, 8)})`,
    durationSec: row.duration_ms && row.duration_ms > 0 ? row.duration_ms / 1000 : null,
    takeId: row.id,
  }
}

async function resolveTargetByAsset(
  pool: Pool,
  projectId: string,
  userId: string,
  assetId: string,
): Promise<ResolvedVideoTarget | { error: string }> {
  if (!UUID_RE.test(assetId)) return { error: '无效的 assetId（必须为 UUID）。' }
  const r = await pool.query<{ id: string; name: string; blob_sha: string | null }>(
    `SELECT a.id::text AS id, a.name, a.blob_sha
       FROM studio_assets a
      WHERE a.id = $1 AND a.project_id = $2 AND a.user_id = $3`,
    [assetId, projectId, userId],
  )
  const row = r.rows[0]
  if (!row) return { error: '未找到属于当前项目的该素材（assetId 不存在或无权限访问）。' }
  if (!row.blob_sha) return { error: '该素材尚无可用的视频文件。' }
  return {
    blobSha: row.blob_sha,
    label: row.name || `素材 ${row.id.slice(0, 8)}`,
    durationSec: null,
    assetId: row.id,
  }
}

function durationFromNode(node: WorkflowNode): number | null {
  const outMs = Number(node.outputData?.durationMs)
  if (Number.isFinite(outMs) && outMs > 0) return outMs / 1000
  const cfgSec = Number(node.config?.durationSec)
  if (Number.isFinite(cfgSec) && cfgSec > 0) return cfgSec
  return null
}

async function resolveTargetByNode(
  args: RunDirectorVideoInspectArgs,
  rawNodeId: string,
): Promise<ResolvedVideoTarget | { error: string; nodeId?: string }> {
  const graph = await args.store.getGraph(args.userId, args.projectId)
  const aliases = args.aliasToId ?? buildLocalAliasMap(graph.nodes)
  const nodeId = resolveNodeUuid(rawNodeId, aliases)
  const node = nodeId ? graph.nodes.find((n) => n.id === nodeId) : undefined
  if (!node) return { error: `未找到画布节点「${rawNodeId}」，请先调用 inspect_workspace 确认 nodeId。` }

  if (node.activeTakeId && UUID_RE.test(node.activeTakeId)) {
    const byTake = await resolveTargetByTake(args.pool, args.projectId, args.userId, node.activeTakeId)
    if (!('error' in byTake)) {
      return {
        ...byTake,
        label: `${node.label} (${byTake.label})`,
        durationSec: byTake.durationSec ?? durationFromNode(node),
        nodeId: node.id,
      }
    }
  }
  return resolveNodeFallbackTarget(args, node)
}

async function resolveNodeFallbackTarget(
  args: RunDirectorVideoInspectArgs,
  node: WorkflowNode,
): Promise<ResolvedVideoTarget | { error: string; nodeId?: string }> {
  const outSha = typeof node.outputData?.blobSha === 'string' ? node.outputData.blobSha.trim() : ''
  const cfgSha = typeof node.config?.blobSha === 'string' ? node.config.blobSha.trim() : ''
  const blobSha = outSha || cfgSha
  if (blobSha) {
    return { blobSha, label: node.label, durationSec: durationFromNode(node), nodeId: node.id }
  }
  const cfgAssetId = typeof node.config?.assetId === 'string' ? node.config.assetId.trim() : ''
  if (cfgAssetId && UUID_RE.test(cfgAssetId)) {
    const byAsset = await resolveTargetByAsset(args.pool, args.projectId, args.userId, cfgAssetId)
    if (!('error' in byAsset)) {
      return { ...byAsset, label: node.label || byAsset.label, durationSec: durationFromNode(node), nodeId: node.id }
    }
  }
  return {
    error: `节点「${node.label}」尚无可供审片的视频产物，请先运行节点或指定已有视频 takeId/assetId。`,
    nodeId: node.id,
  }
}

function stringList(v: unknown, max = 8): string[] {
  if (!Array.isArray(v)) return []
  return v
    .map((x) => (typeof x === 'string' ? x.trim() : ''))
    .filter(Boolean)
    .slice(0, max)
}

function parseSuggestedTrim(raw: unknown): { inSec?: number; outSec?: number } | undefined {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return undefined
  const rec = raw as Record<string, unknown>
  const inRaw = Number(rec.inSec)
  const outRaw = Number(rec.outSec)
  const trim: { inSec?: number; outSec?: number } = {}
  if (Number.isFinite(inRaw)) trim.inSec = round2(inRaw)
  if (Number.isFinite(outRaw)) trim.outSec = round2(outRaw)
  return trim.inSec !== undefined || trim.outSec !== undefined ? trim : undefined
}

function parseInspectScore(raw: unknown): number {
  const n = Number(raw)
  if (!Number.isFinite(n)) return 0.75
  return round2(n > 1 ? Math.min(1, n / 100) : Math.max(0, n))
}

function parseInspectVerdict(raw: unknown, score: number): ParsedVideoInspect['verdict'] {
  if (raw === 'pass' || raw === 'needs_trim' || raw === 'needs_redo') return raw
  return score >= 0.75 ? 'pass' : 'needs_redo'
}

function parseVideoInspectJson(raw: string): ParsedVideoInspect {
  const start = raw.indexOf('{')
  const end = raw.lastIndexOf('}')
  if (start >= 0 && end > start) {
    try {
      const obj = JSON.parse(raw.slice(start, end + 1)) as Record<string, unknown>
      const score = parseInspectScore(obj.score)
      const verdict = parseInspectVerdict(obj.verdict, score)
      const suggestedTrim = parseSuggestedTrim(obj.suggestedTrim)
      const rawSummary = typeof obj.summary === 'string' ? obj.summary.trim() : ''
      const summary = rawSummary
        ? rawSummary.slice(0, 240)
        : verdict === 'pass'
          ? '视频画面与节奏整体通过审片'
          : '视频存在需要裁剪或重做的瑕疵'
      return {
        verdict,
        score,
        summary,
        visualIssues: stringList(obj.visualIssues),
        headTailIssues: stringList(obj.headTailIssues),
        audioIssues: stringList(obj.audioIssues),
        ...(suggestedTrim ? { suggestedTrim } : {}),
        fixPlan: stringList(obj.fixPlan),
      }
    } catch {
      /* fall through to plain text summary */
    }
  }
  return {
    verdict: 'pass',
    score: 0.75,
    summary: raw.trim().slice(0, 240) || '已完成视频审片',
    visualIssues: [],
    headTailIssues: [],
    audioIssues: [],
    fixPlan: [],
  }
}

function buildDirectorInspectPrompt(
  label: string,
  mode: VideoReviewMode,
  hasAudio: boolean,
  durationSec: number,
  focus?: string,
): string {
  const guidance = buildVideoReviewGuidance(mode, hasAudio, 0)
  return [
    `你是专业影视审片导演，正在审看视频「${label}」（约 ${round2(durationSec)} 秒）。`,
    guidance,
    focus ? `本次重点审片关注点：${focus}` : '',
    '请给出客观、可执行的审片结论，并只输出一个 JSON 对象（不要附加 Markdown 代码块或多余说明）：',
    '{"verdict":"pass|needs_trim|needs_redo","score":0.85,"summary":"一句中文总评","visualIssues":[],"headTailIssues":[],"audioIssues":[],"suggestedTrim":{"inSec":0,"outSec":5},"fixPlan":[]}',
  ]
    .filter(Boolean)
    .join('\n')
}

function reviewModeLabel(mode: VideoReviewMode, hasAudio: boolean): string {
  if (mode === 'native_video') return '原生视频+音频'
  if (mode === 'frames_and_audio' && hasAudio) return '6帧全片拼图+原生音频'
  return '6帧全片拼图'
}

function inspectFail(summary: string, nodeId?: string): RunDirectorVideoInspectResult {
  return { ok: false, summary, ...(nodeId ? { targetNodeIds: [nodeId] } : {}), costCredits: 0n }
}

function checkInspectDeps(args: RunDirectorVideoInspectArgs): string | null {
  if (!args.grok) return '当前实例未配置导演审片模型通道，暂无法执行 inspect_video。'
  if (!args.blobs) return '当前实例未配置文件存储，暂无法读取视频素材。'
  if (!args.compose?.configured()) return '视频审片沙箱（FFmpeg）未配置，暂无法提取视频画面与音轨进行审片。'
  return null
}

async function resolveInspectVideoTarget(
  args: RunDirectorVideoInspectArgs,
): Promise<ResolvedVideoTarget | { error: string; nodeId?: string }> {
  if (args.takeId) return resolveTargetByTake(args.pool, args.projectId, args.userId, args.takeId)
  if (args.assetId) return resolveTargetByAsset(args.pool, args.projectId, args.userId, args.assetId)
  if (args.nodeId) return resolveTargetByNode(args, args.nodeId)
  return { error: 'inspect_video 需要提供 nodeId、takeId 或 assetId 之一。' }
}

export async function runDirectorVideoInspect(
  args: RunDirectorVideoInspectArgs,
): Promise<RunDirectorVideoInspectResult> {
  const depErr = checkInspectDeps(args)
  if (depErr) return inspectFail(depErr)

  const resolved = await resolveInspectVideoTarget(args)
  if ('error' in resolved) return inspectFail(resolved.error, resolved.nodeId)

  const uidBig = BigInt(args.userId)
  const file = await args.blobs!.open(uidBig, resolved.blobSha)
  if (!file) return inspectFail(`目标视频文件不可用或无权访问（${resolved.label}）。`, resolved.nodeId)
  if (!file.mime.startsWith('video/')) {
    return inspectFail(`目标素材并非视频（mime=${file.mime}），inspect_video 仅支持视频审片。`, resolved.nodeId)
  }

  const jobPrefix = `dir-${randomUUID().replace(/-/g, '').slice(0, 12)}`
  const durationSec =
    resolved.durationSec ??
    (await probeVideoDurationSec(args.compose!, file.path, jobPrefix, 10, args.signal))
  const prepared = await prepareVideoReviewMedia({
    compose: args.compose!,
    videoPath: file.path,
    durationSec,
    modelId: args.directorModel,
    jobIdPrefix: jobPrefix,
    signal: args.signal,
  })
  const prompt = buildDirectorInspectPrompt(
    resolved.label,
    prepared.mode,
    prepared.hasAudio,
    durationSec,
    args.focus,
  )
  const requestId =
    args.requestId ?? `studio-inspect:${args.projectId.slice(0, 8)}:${randomUUID().slice(0, 12)}`
  const res = await args.grok!({
    userId: uidBig,
    containerId: null,
    requestId,
    model: args.directorModel,
    prompt,
    ...(prepared.image ? { image: prepared.image } : {}),
    ...(prepared.media ? { media: prepared.media } : {}),
    billTo: 'user',
    signal: args.signal,
  })
  const costCredits = await grokCharged(args.pool, uidBig, res.requestId).catch(() => 0n)
  const parsed = parseVideoInspectJson(res.text)
  const data: Record<string, unknown> = {
    targetLabel: resolved.label,
    ...(resolved.nodeId ? { nodeId: resolved.nodeId } : {}),
    ...(resolved.takeId ? { takeId: resolved.takeId } : {}),
    ...(resolved.assetId ? { assetId: resolved.assetId } : {}),
    durationSec: round2(durationSec),
    reviewMode: prepared.mode,
    audioInspected: prepared.hasAudio,
    sampledPoints: prepared.sampledPoints,
    model: res.model,
    costCredits: costCredits.toString(),
    ...parsed,
  }
  return {
    ok: true,
    summary: `已审片「${resolved.label}」（${reviewModeLabel(prepared.mode, prepared.hasAudio)}，评分 ${parsed.score}）：${parsed.summary}`,
    detail: JSON.stringify(data),
    ...(resolved.nodeId ? { targetNodeIds: [resolved.nodeId] } : {}),
    data,
    costCredits,
  }
}
