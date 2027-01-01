import type { PoolClient } from 'pg'
import { HttpError } from '../../http/util.js'
import { forCut } from './cutRevisions.js'
import type { WorkflowNode, WorkflowTimeline } from './types.js'

export type DeliveryRequest = {
  composeNodeId: string
  takeId: string
  revisionId: string
  previousTakeId: string | null
}
export type FinalDelivery = Omit<DeliveryRequest, 'previousTakeId'> & {
  version: number
  blobSha: string
  previewSha?: string
  srtSha?: string
}

const conflict = () =>
  new HttpError(409, 'STUDIO_REVISION_CHANGED', '成片、剪辑或定稿已变化，请刷新核对后再设为定稿。')

/** The caller holds the owned project lock. A pin is not a new cut: only
 * snapshot an existing render and never adopt a residual or detached take. */
export async function pinDelivery(
  db: PoolClient,
  projectId: string,
  userId: string,
  settings: Record<string, unknown>,
  nodes: WorkflowNode[],
  request: DeliveryRequest,
): Promise<FinalDelivery> {
  const { composeNodeId, revisionId, takeId, previousTakeId } = request
  const prior = settings.finalDelivery as FinalDelivery | undefined
  if ((prior?.takeId ?? null) !== previousTakeId && prior?.takeId !== takeId) throw conflict()

  const node = nodes.find((n) => n.id === composeNodeId)
  if (
    node?.kind !== 'compose_cut' ||
    node.status !== 'succeeded' ||
    node.stale ||
    node.activeTakeId !== takeId ||
    node.outputData?.revisionId !== revisionId ||
    node.outputData.takeId !== takeId
  )
    throw conflict()
  const branch = await forCut(db, projectId, settings, composeNodeId)
  const timeline = branch.workflowTimeline as WorkflowTimeline | undefined
  if (timeline?.composeNodeId !== composeNodeId || timeline.revisionId !== revisionId)
    throw conflict()

  // Read links from the immutable take and its owned references, never the client.
  const result = await db.query<{ version: number; blob_sha: string; srt_sha: string | null; preview_sha: string | null }>(
    `SELECT t.version, t.blob_sha, t.meta->>'srtSha' AS srt_sha, t.meta->>'previewSha' AS preview_sha
     FROM studio_takes t
     WHERE t.project_id=$1 AND t.id=$2 AND t.owner_kind='final' AND t.owner_id=$3
       AND t.status='succeeded' AND t.meta->>'revisionId'=$4
       AND t.meta->>'detached' IS DISTINCT FROM 'true'
       AND EXISTS (SELECT 1 FROM studio_blob_refs b WHERE b.user_id=$5 AND b.ref_kind='final'
                   AND b.ref_id=t.id AND b.sha256=t.blob_sha)
       AND (t.meta->>'previewSha' IS NULL OR EXISTS (
         SELECT 1 FROM studio_blob_refs b WHERE b.user_id=$5 AND b.ref_kind='final'
           AND b.ref_id=t.id AND b.sha256=t.meta->>'previewSha'))
       AND (t.meta->>'srtSha' IS NULL OR EXISTS (
         SELECT 1 FROM studio_blob_refs b WHERE b.user_id=$5 AND b.ref_kind='final'
           AND b.ref_id=t.id AND b.sha256=t.meta->>'srtSha'))`,
    [projectId, takeId, composeNodeId, revisionId, userId],
  )
  const take = result.rows[0]
  if (
    !take ||
    take.blob_sha !== node.outputData.blobSha ||
    (take.preview_sha ?? null) !== (node.outputData.previewSha ?? null) ||
    (take.srt_sha ?? null) !== (node.outputData.srtSha ?? null)
  )
    throw conflict()
  const finalDelivery: FinalDelivery = {
    composeNodeId,
    takeId,
    revisionId,
    version: take.version,
    blobSha: take.blob_sha,
    ...(take.preview_sha ? { previewSha: take.preview_sha } : {}),
    ...(take.srt_sha ? { srtSha: take.srt_sha } : {}),
  }
  if (prior?.takeId !== takeId) {
    await db.query(
      `UPDATE studio_projects SET settings = settings || jsonb_build_object('finalDelivery', $2::jsonb),
         rev=rev+1, updated_at=NOW() WHERE id=$1 AND user_id=$3`,
      [projectId, JSON.stringify(finalDelivery), userId],
    )
  }
  return finalDelivery
}
