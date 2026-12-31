import type { Pool, PoolClient } from 'pg'

export interface OwnedTrack {
  id: string
  title: string
  blob_sha: string
  mime: string
  duration_ms: number | null
  bpm: string | null
  origin: 'user-upload' | 'user-generated'
  rights_statement: Record<string, unknown> | null
  source_project_title: string | null
}

// $1 is always the authenticated owner. A matching hash on some *other* object
// is not ownership of this track. Resolve the same projection at search, queue
// admission and execution; deleted projects and GC'd takes are never selectable.
// UNION ALL before pagination keeps a single stable order across both sources.
export const OWNED_TRACKS = `(
  SELECT u.id, u.title, u.blob_sha, u.mime, u.duration_ms, u.bpm::text AS bpm,
         'user-upload'::text AS origin, u.rights_statement,
         NULL::text AS source_project_title, u.created_at
  FROM studio_user_tracks u
  JOIN studio_blob_refs r ON r.user_id=u.user_id AND r.sha256=u.blob_sha
                         AND r.ref_kind='upload' AND r.ref_id=u.id
  WHERE u.user_id=$1 AND u.deleted_at IS NULL
  UNION ALL
  SELECT t.id, COALESCE(NULLIF(btrim(a.name), ''), NULLIF(btrim(n.label), ''),
                        NULLIF(btrim(t.meta#>>'{track,title}'), ''), '配乐 · v'||t.version::text) AS title,
         t.blob_sha, b.mime,
         CASE WHEN t.meta->>'durationMs' ~ '^[1-9][0-9]{0,8}$'
              THEN (t.meta->>'durationMs')::int END AS duration_ms,
         NULL::text AS bpm, 'user-generated'::text AS origin, NULL::jsonb AS rights_statement,
         COALESCE(NULLIF(btrim(p.title), ''), '未命名影片') AS source_project_title, t.created_at
  FROM studio_projects p
  JOIN studio_takes t ON t.project_id=p.id
  JOIN studio_blob_refs r ON r.user_id=p.user_id AND r.sha256=t.blob_sha
                         AND r.ref_kind='take' AND r.ref_id=t.id
  JOIN studio_blobs b ON b.sha256=t.blob_sha AND b.mime IN ('audio/wav','audio/mpeg')
  LEFT JOIN studio_assets a ON a.id=t.owner_id AND a.project_id=p.id AND a.user_id=p.user_id
                           AND a.blob_sha=t.blob_sha AND a.meta->>'source'='director_tools'
                           AND a.meta#>>'{job,kind}'='music'
  LEFT JOIN studio_workflow_nodes n ON n.id=t.owner_id AND n.project_id=p.id
  WHERE p.user_id=$1 AND p.deleted_at IS NULL AND t.status='succeeded'
    AND (
      (t.op='creative.music' AND t.owner_kind='bible' AND a.id IS NOT NULL)
      OR (t.op='music.generate' AND t.owner_kind IN ('bible','music')
          AND NOT (t.meta ? 'creativeAssetId'))
    )
) AS owned_tracks`

// Fixed at module initialization; only the owner and track UUID are bound per request.
const OWNED_TRACK_BY_ID = `SELECT * FROM ${OWNED_TRACKS} WHERE id=$2::uuid`

/** Reject ambiguous UUID collisions across uploads and takes, not just missing rows. */
export async function getOwnedTrack(db: Pool | PoolClient, userId: string, id: string) {
  const result = await db.query<OwnedTrack>(OWNED_TRACK_BY_ID, [userId, id])
  return result.rows.length === 1 ? result.rows[0] : undefined
}
