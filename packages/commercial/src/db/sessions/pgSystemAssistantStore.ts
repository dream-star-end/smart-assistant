/** PG sessions backend helpers for system-assistant operations (keeps all six-table SQL inside db/sessions/). */
import { query, type QueryRunner } from '../queries.js'
import { SessionMetadataConflict } from '../sessionMetadataApproval.js'

const CLOCK_MS_SQL = '(floor(EXTRACT(EPOCH FROM clock_timestamp())*1000))::BIGINT'

export interface PgSessionWriteSnapshot {
  id: string
  title: string
  archived: boolean
  projectId: string | null
  modelId: string | null
  messageCount: number
  version: string
}

export interface PgLiveProjectSnapshot {
  id: string
  name: string
  color: string | null
  instructions: string | null
  pinned: boolean
  archived: boolean
  boardProjectId: string | null
  isResearchDefault: boolean
  sessionCount: number
  version: string
}

export async function readWechatBindingStatus(
  owner: string,
  runner?: QueryRunner,
): Promise<{ status: string } | null> {
  const res = await query<{ status: string }>(
    'SELECT status FROM wechat_bindings WHERE user_id = $1 LIMIT 1',
    [owner],
    runner,
  ).catch(() => ({ rows: [] as { status: string }[] }))
  return res.rows[0] ?? null
}

export async function readSessionWriteSnapshot(
  owner: string,
  sessionId: string,
  runner?: QueryRunner,
): Promise<PgSessionWriteSnapshot | null> {
  const res = await query<{
    id: string
    title: string
    archived: boolean
    project_id: string | null
    model_id: string | null
    message_count: number
    version: string
  }>(
    `SELECT id, title, (archived_at IS NOT NULL) AS archived, project_id, model_id,
            COALESCE(message_count, 0)::int AS message_count, xmin::text AS version
       FROM client_sessions
      WHERE id = $1 AND user_id = $2 AND deleted_at IS NULL`,
    [sessionId, owner],
    runner,
  )
  const row = res.rows[0]
  if (!row) return null
  return {
    id: row.id,
    title: row.title,
    archived: Boolean(row.archived),
    projectId: row.project_id ?? null,
    modelId: row.model_id ?? null,
    messageCount: Number(row.message_count) || 0,
    version: row.version,
  }
}

export async function softDeleteSessionInTx(
  runner: QueryRunner,
  sessionId: string,
  owner: string,
  expectedVersion: string,
): Promise<boolean> {
  const now = Date.now()
  const deleted = await query(
    `UPDATE client_sessions
        SET deleted_at = $1,
            updated_at = GREATEST(updated_at + 1, ${CLOCK_MS_SQL}),
            messages = '[]', message_count = 0, last_preview = ''
      WHERE id = $2 AND user_id = $3 AND deleted_at IS NULL AND xmin::text = $4`,
    [now, sessionId, owner, expectedVersion],
    runner,
  )
  if ((deleted.rowCount ?? 0) === 0) {
    const exists = await query(
      'SELECT 1 FROM client_sessions WHERE id = $1 AND user_id = $2 AND deleted_at IS NULL',
      [sessionId, owner],
      runner,
    )
    if ((exists.rowCount ?? 0) > 0) throw new SessionMetadataConflict()
    return false
  }
  await query('DELETE FROM client_session_user_payloads WHERE session_id = $1 AND user_id = $2', [sessionId, owner], runner)
  await query('DELETE FROM client_session_archive_chunks WHERE session_id = $1', [sessionId], runner)
  await query('DELETE FROM client_session_archived_ids WHERE session_id = $1', [sessionId], runner)
  await query('DELETE FROM turn_tape_recovery_links WHERE session_id = $1', [sessionId], runner)
  await query('DELETE FROM client_session_turn_tapes WHERE session_id = $1', [sessionId], runner)
  await query(
    'DELETE FROM pending_usage_patches WHERE user_id = $2 AND parent_session_id = $1 AND parent_session_id IS NOT NULL',
    [sessionId, owner],
    runner,
  )
  return true
}

export async function readLiveProjectSnapshotWithSessionCount(
  owner: string,
  projectId: string,
  runner?: QueryRunner,
): Promise<PgLiveProjectSnapshot | null> {
  const res = await query<{
    id: string
    name: string
    color: string | null
    instructions: string | null
    pinned_at: string | null
    archived_at: string | null
    board_project_id: string | null
    is_research_default: boolean | null
    session_count: string
    version: string
  }>(
    `SELECT p.id, p.name, p.color, p.instructions, p.pinned_at, p.archived_at, p.board_project_id,
            p.is_research_default, p.xmin::text AS version,
            COALESCE((SELECT COUNT(*) FROM client_sessions cs WHERE cs.user_id = $1 AND cs.project_id = p.id AND cs.deleted_at IS NULL), 0)::text AS session_count
       FROM chat_projects p
      WHERE p.id = $2 AND p.user_id = $1 AND p.deleted_at IS NULL`,
    [owner, projectId],
    runner,
  )
  const r = res.rows[0]
  if (!r) return null
  return {
    id: r.id,
    name: r.name,
    color: r.color,
    instructions: r.instructions,
    pinned: r.pinned_at !== null,
    archived: r.archived_at !== null,
    boardProjectId: r.board_project_id ?? null,
    isResearchDefault: r.is_research_default === true,
    sessionCount: Number(r.session_count) || 0,
    version: r.version,
  }
}

export async function relinkSessionsToProjectInTx(
  runner: QueryRunner,
  projectId: string,
  owner: string,
  sessionIds: readonly string[],
): Promise<number> {
  if (sessionIds.length === 0) return 0
  const res = await query<{ id: string }>(
    `UPDATE client_sessions SET project_id = $1, updated_at = GREATEST(updated_at + 1, ${CLOCK_MS_SQL})
      WHERE user_id = $2 AND id = ANY($3::text[]) AND project_id IS NULL AND deleted_at IS NULL RETURNING id`,
    [projectId, owner, sessionIds],
    runner,
  )
  return res.rows.length
}

export async function unlinkProjectSessionsInTx(
  runner: QueryRunner,
  projectId: string,
  owner: string,
): Promise<string[]> {
  const res = await query<{ id: string }>(
    `UPDATE client_sessions SET project_id = NULL, updated_at = GREATEST(updated_at + 1, ${CLOCK_MS_SQL})
      WHERE user_id = $1 AND project_id = $2 AND deleted_at IS NULL RETURNING id`,
    [owner, projectId],
    runner,
  )
  return res.rows.map(r => r.id)
}
