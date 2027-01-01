import type { PoolClient } from 'pg'
import { rootLogger } from '../logging/logger.js'

const uuid = /^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/i

type Publication = { takeId: string; nodeId: string | null; runId: string | null }

/** The two actual commit sites use different event envelopes. Neither a
 * progress hint, adopting an old take, nor a late archived cut is a delivery. */
export function filmCandidate(
  type: string,
  payload: Record<string, unknown>,
): Publication | undefined {
  const { nodeId, runId, activeTakeId, takeId } = payload
  if (type === 'compose.done' && typeof takeId === 'string' && uuid.test(takeId))
    return { takeId, nodeId: null, runId: null }
  if (
    type === 'workflow.node_status' &&
    payload.status === 'succeeded' &&
    typeof activeTakeId === 'string' &&
    uuid.test(activeTakeId) &&
    typeof nodeId === 'string' &&
    uuid.test(nodeId) &&
    typeof runId === 'string' &&
    uuid.test(runId)
  )
    return { takeId: activeTakeId, nodeId, runId }
}

// Returned by the existing event INSERT. Non-final nodes do not acquire
// savepoints, contact the inbox or perform an extra database round trip.
export const FINAL_TAKE_CHECK = `,
  EXISTS (SELECT 1 FROM studio_takes t WHERE t.id=$4 AND t.project_id=$1
    AND t.owner_kind='final' AND t.status='succeeded' AND t.blob_sha IS NOT NULL) AS publish_film`

// Every variable is resolved against committed task state inside the same
// project transaction. Do not embed titles, prompts or signed URLs in Markdown.
// One occurrence per take, even if workers replay the same success event.
export const FILM_NOTICE_SQL = `
  WITH verified AS (
    SELECT p.id, p.user_id, p.title, p.spent_credits, t.id AS take_id, t.version,
           COALESCE(t.qa->>'passed', t.meta->'qa'->>'passed') AS passed,
           CASE WHEN t.meta->>'durationMs' ~ '^[0-9]{1,8}$'
                THEN round((t.meta->>'durationMs')::numeric / 1000, 1) END AS seconds
    FROM studio_projects p
    JOIN users u ON u.id=p.user_id AND u.status='active'
    JOIN studio_takes t ON t.project_id=p.id AND t.id=$2 AND t.owner_kind='final'
    JOIN studio_blobs f ON f.sha256=t.blob_sha AND f.mime LIKE 'video/%' AND f.bytes>0
    WHERE p.id=$1 AND p.deleted_at IS NULL AND p.status<>'canceled'
      AND t.status='succeeded' AND t.meta->>'detached' IS DISTINCT FROM 'true'
      AND EXISTS (SELECT 1 FROM studio_blob_refs b WHERE b.user_id=p.user_id
                   AND b.ref_kind='final' AND b.ref_id=t.id AND b.sha256=t.blob_sha)
      AND (($3::uuid IS NULL AND t.owner_id=p.id AND NOT EXISTS (
              SELECT 1 FROM studio_takes newer WHERE newer.owner_kind='final'
                AND newer.owner_id=p.id AND newer.project_id=p.id AND newer.status='succeeded'
                AND newer.version>t.version AND newer.blob_sha IS NOT NULL
                AND newer.meta->>'variantKey' IS NOT DISTINCT FROM t.meta->>'variantKey')) OR
           (t.owner_id=$3 AND t.meta->>'runId'=$4 AND EXISTS (
             SELECT 1 FROM studio_workflow_nodes n
              WHERE n.project_id=p.id AND n.id=$3 AND n.kind='compose_cut'
                AND n.active_take_id=t.id AND n.status='succeeded' AND NOT n.stale
                AND n.output_data->>'blobSha'=t.blob_sha)))
  ), posted AS (
    INSERT INTO inbox_messages
      (audience,user_id,title,body_md,level,category,thread_key,created_by,notify_email,
       source_type,source_id,source_phase)
    SELECT 'user',v.user_id,
      '媒体工坊 · ' || COALESCE(NULLIF(left(trim(regexp_replace(v.title,'[[:cntrl:]]',' ','g')),130),''),'未命名项目') || ' · 成片 v' || v.version,
      '成片 v' || v.version || ' 已生成。' ||
      CASE WHEN v.seconds IS NULL THEN '' ELSE '时长 ' || v.seconds || ' 秒。' END ||
      '项目累计消耗 ' || v.spent_credits || ' 积分。' || chr(10) || chr(10) ||
      CASE v.passed WHEN 'true' THEN '文件检查通过，画面与声音请以实际播放为准。'
        WHEN 'false' THEN '文件检查有异常，请先核对画面、音轨和时长。'
        ELSE '请在工坊中检查画面和音轨。' END || chr(10) || chr(10) ||
      '[打开工坊查看成片](/studio/p/' || v.id::text || '?view=film)',
      CASE v.passed WHEN 'false' THEN 'warning' ELSE 'info' END,
      'automation','studio:' || v.id::text,sender.id,FALSE,
      'studio_film',v.user_id,v.take_id::text
    FROM verified v CROSS JOIN
      (SELECT id FROM users WHERE role='admin' AND status='active' ORDER BY id LIMIT 1) sender
    ON CONFLICT (source_type,source_id,source_phase) WHERE source_type IS NOT NULL DO NOTHING
    RETURNING id
  )
  INSERT INTO studio_events (project_id, type, payload)
    SELECT $1, 'compose.delivered', jsonb_build_object('message','媒体工坊有新成片')
    FROM posted`

/** The studio job already owns the transaction; an inbox fault cannot turn a
 * successful render into a failed task or cause a paid retry. */
export async function postFilmNotice(db: PoolClient, projectId: string, candidate: Publication) {
  await db.query('SAVEPOINT studio_film_notice')
  try {
    await db.query(FILM_NOTICE_SQL, [
      projectId,
      candidate.takeId,
      candidate.nodeId,
      candidate.runId,
    ])
  } catch (error) {
    await db.query('ROLLBACK TO SAVEPOINT studio_film_notice')
    rootLogger.warn('studio_film_notice_failed', {
      projectId,
      takeId: candidate.takeId,
      code: (error as { code?: string } | null)?.code,
    })
  }
  await db.query('RELEASE SAVEPOINT studio_film_notice')
}
