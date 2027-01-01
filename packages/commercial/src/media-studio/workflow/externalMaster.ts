import { randomUUID } from 'node:crypto'
import type { PoolClient } from 'pg'
import { HttpError } from '../../http/util.js'
import type { WorkflowEdgeUpsert, WorkflowGraphPatch, WorkflowNodeUpsert } from './store.js'
import type { TimelineAudioTrack, TimelineClip, WorkflowNode, WorkflowTimeline } from './types.js'

/** Only identifiers, never client paths, file hashes or a synthetic QA receipt. */
export type MasterImport = {
  masterAssetId: string
  previewAssetId?: string
  /** Absent: leave the pin alone. Null: pin only if no previous pin exists. */
  pinPreviousTakeId?: string | null
}

const uuid = (id: unknown): id is string =>
  typeof id === 'string' && /^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/.test(id)
function invalid(message: string): never {
  throw new HttpError(400, 'INVALID_PATCH', message)
}

export function validateMasterPatch(patch: WorkflowGraphPatch) {
  const request = patch.importMaster
  if (request === undefined) return
  if (!request || !uuid(request.masterAssetId) ||
    (request.previewAssetId !== undefined && !uuid(request.previewAssetId)) ||
    (request.pinPreviousTakeId != null && !uuid(request.pinPreviousTakeId)) ||
    Object.keys(request).some(k => !['masterAssetId', 'previewAssetId', 'pinPreviousTakeId'].includes(k)) ||
    Object.keys(patch).some(k => !['importMaster', 'timeline', 'expectedRevisionId'].includes(k)) ||
    patch.expectedRevisionId === undefined || !patch.timeline || !Array.isArray(patch.timeline.clips) ||
    !patch.timeline.clips.length || !Array.isArray(patch.timeline.audioTracks) ||
    (patch.timeline.revisionId != null && patch.timeline.revisionId !== patch.expectedRevisionId))
    invalid('导入母版须单独提交项目内素材、完整剪辑与当前版本；首次请传 expectedRevisionId: null。')
}

type Item = (TimelineClip | TimelineAudioTrack) & { assetId?: string }
type Asset = { id: string; name: string; blob_sha: string; mime: string }
type Take = { id: string; owner_id: string; blob_sha: string; mime: string }
type MasterSource = { master: Asset; preview?: Asset }

/** Resolve references while holding the owned project lock. Build a fresh branch
 * through the ordinary DAG, limits and saveCut path; never overwrite a render. */
export async function planMaster(
  db: PoolClient,
  projectId: string,
  userId: string,
  nodes: Map<string, WorkflowNode>,
  timeline: WorkflowTimeline,
  request: MasterImport,
) {
  const assetIds = new Set([request.masterAssetId])
  if (request.previewAssetId) assetIds.add(request.previewAssetId)
  const takes = new Set<string>()
  const entries: Item[] = [...timeline.clips, ...timeline.audioTracks]
  for (const entry of entries) {
    if (!Number.isFinite(entry.durationSec) || entry.durationSec < ('kind' in entry ? 0.1 : 0.5) ||
        (entry.inSec !== undefined && (!Number.isFinite(entry.inSec) || entry.inSec < 0)) ||
        (entry.outSec !== undefined && (!Number.isFinite(entry.outSec) || entry.outSec > entry.durationSec)) ||
        (entry.outSec ?? entry.durationSec) <= (entry.inSec ?? 0))
      invalid('请提供素材完整时长 durationSec 和有效的入点、出点。')
    if (entry.assetId !== undefined) {
      if (!uuid(entry.assetId) || entry.nodeId || entry.takeId) invalid('素材请单独指定 assetId。')
      assetIds.add(entry.assetId)
    } else {
      const node = entry.nodeId && nodes.get(entry.nodeId)
      if (!node) invalid('片段须引用本项目节点或上传素材。')
      if (node.kind === 'source_asset' && !entry.takeId && uuid(node.config.assetId)) {
        assetIds.add(node.config.assetId)
      } else {
        const takeId = entry.takeId ?? node.activeTakeId
        if (!uuid(takeId)) invalid('片段尚无可锁定的版本，请使用已有成片或素材。')
        takes.add(takeId)
      }
    }
  }
  const assets = await db.query<Asset>(
    `SELECT a.id, a.name, a.blob_sha, b.mime FROM studio_assets a
       JOIN studio_blobs b ON b.sha256=a.blob_sha
       JOIN studio_blob_refs r ON r.user_id=a.user_id AND r.sha256=a.blob_sha
          AND r.ref_kind='upload' AND r.ref_id=a.id
      WHERE a.project_id=$1 AND a.user_id=$2 AND a.kind='upload' AND a.id=ANY($3::uuid[])
      FOR SHARE OF a,r`, [projectId, userId, [...assetIds]])
  const byAsset = new Map(assets.rows.map(a => [a.id, a]))
  const master = byAsset.get(request.masterAssetId)
  const preview = request.previewAssetId ? byAsset.get(request.previewAssetId) : undefined
  if (master?.mime !== 'video/mp4' || (request.previewAssetId && preview?.mime !== 'video/mp4') ||
      preview?.blob_sha === master.blob_sha)
    invalid('母版与可选预览须为本项目不同的 MP4 上传素材。')
  const selected = await db.query<Take>(
    `SELECT t.id, t.owner_id, t.blob_sha, b.mime FROM studio_takes t
       JOIN studio_blobs b ON b.sha256=t.blob_sha
      WHERE t.project_id=$1 AND t.status='succeeded' AND t.id=ANY($3::uuid[])
        AND EXISTS (SELECT 1 FROM studio_blob_refs r WHERE r.user_id=$2 AND r.sha256=t.blob_sha)`,
    [projectId, userId, [...takes]])
  const byTake = new Map(selected.rows.map(t => [t.id, t]))
  const composeNodeId = randomUUID()
  const x = Math.max(0, ...[...nodes.values()].map(n => n.position.x)) + 360
  const sources = new Map<string, string>()
  const upsertNodes: WorkflowNodeUpsert[] = []
  const edges = new Map<string, WorkflowEdgeUpsert>()
  function resolve<T extends Item>(row: T, kind: 'video' | 'audio'): T {
    const node = row.nodeId ? nodes.get(row.nodeId) : undefined
    const assetId = row.assetId ?? (node?.kind === 'source_asset' && !row.takeId ? node.config.assetId : undefined)
    const takeId = assetId ? undefined : row.takeId ?? node?.activeTakeId
    const take = takeId && byTake.get(takeId)
    const media = take || (typeof assetId === 'string' && byAsset.get(assetId))
    const port = media && media.mime.startsWith('video/') ? 'video' : kind
    if (!media || !media.mime.startsWith(port + '/') ||
        ('blobSha' in row && row.blobSha && row.blobSha !== media.blob_sha) ||
        (take && take.owner_id !== node?.id && take.owner_id !== node?.config.shotId && take.owner_id !== node?.config.lineId) ||
        (node?.kind === 'source_asset' && node.config.blobSha && node.config.blobSha !== media.blob_sha))
      invalid('片段的素材类型、版本或归属不匹配，请重新选择。')
    let nodeId = node?.id ?? sources.get(media.id)
    if (!nodeId) {
      nodeId = randomUUID()
      const name = byAsset.get(media.id)!.name
      upsertNodes.push({ id: nodeId, kind: 'source_asset', label: name,
        position: { x, y: 60 + sources.size * 220 },
        config: { name, assetId: media.id, mediaKind: port, blobSha: media.blob_sha } })
      sources.set(media.id, nodeId)
    }
    edges.set(nodeId + port, { sourceNodeId: nodeId, sourcePort: port, targetNodeId: composeNodeId, targetPort: port })
    return { ...row, nodeId, ...(take ? { takeId: take.id } : {}), ...(kind === 'video' ? { blobSha: media.blob_sha } : {}) }
  }
  const cut: WorkflowTimeline = {
    ...timeline, composeNodeId, editSummary: timeline.editSummary || '外部精剪回写',
    clips: timeline.clips.map(row => resolve(row, 'video')),
    audioTracks: timeline.audioTracks.map(row => resolve(row, 'audio')),
    clipMode: 'manual', audioMode: 'manual', exportMode: 'timeline',
  }
  upsertNodes.push({ id: composeNodeId, kind: 'compose_cut', label: '外部精剪 · 母版',
    position: { x: x + 360, y: 60 }, config: { editMode: 'direct', transition: 'cut' } })
  return { source: { master, preview }, patch: { timeline: cut, upsertNodes, upsertEdges: [...edges.values()] } }
}

/** No additional storage charge: these exact blob refs are already owned and
 * locked for this user in planMaster. Insert the final refs in the same tx. */
export async function saveMaster(
  db: PoolClient, projectId: string, userId: string, timeline: WorkflowTimeline,
  { master, preview }: MasterSource,
) {
  const takeId = randomUUID()
  const { composeNodeId, revisionId } = timeline
  if (!composeNodeId || !revisionId) invalid('母版缺少剪辑版本。')
  const meta = {
    revisionId, masterAssetId: master.id,
    ...(preview ? { previewAssetId: preview.id, previewSha: preview.blob_sha } : {}),
  }
  await db.query(
    `INSERT INTO studio_takes(id, project_id, owner_kind, owner_id, version, provider, model, op,
        status, blob_sha, meta, finished_at)
      VALUES ($1,$2,'final',$3,1,'upload','external-master','import.master','succeeded',$4,$5::jsonb,NOW())`,
    [takeId, projectId, composeNodeId, master.blob_sha, JSON.stringify(meta)])
  await db.query(
    `INSERT INTO studio_blob_refs(user_id,sha256,ref_kind,ref_id)
      SELECT $1,sha,'final',$2 FROM unnest($3::text[]) AS sha`,
    [userId, takeId, preview ? [master.blob_sha, preview.blob_sha] : [master.blob_sha]])
  const output = { ...meta, takeId, blobSha: master.blob_sha, mime: master.mime, provider: 'upload', model: 'external-master' }
  const saved = await db.query(
    `UPDATE studio_workflow_nodes SET status='succeeded', stale=FALSE, progress=100,
       progress_label='已导入母版', active_take_id=$3, output_data=$4::jsonb, updated_at=NOW()
       WHERE id=$1 AND project_id=$2 AND kind='compose_cut' AND status='idle'`,
    [composeNodeId, projectId, takeId, JSON.stringify(output)])
  if (saved.rowCount !== 1) invalid('母版合成分支保存失败。')
  await db.query(
    "UPDATE studio_projects SET status = 'done' WHERE id=$1 AND user_id=$2 AND status='draft'",
    [projectId, userId])
  return { ...output, composeNodeId, revisionId }
}
