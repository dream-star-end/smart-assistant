import { query, type QueryRunner } from '../queries.js'

export interface OwnedSessionForShare {
  id: string
  title: string
  messages: string
}

/**
 * Look up an active, non-deleted session owned by a commercial user for creating a read-only share snapshot.
 * Kept under `db/sessions/` so all SQL against the six authoritative master session tables stays in the backend layer (RFC D6b).
 */
export async function loadOwnedSessionForShare(
  userId: string,
  sessionId: string,
  runner?: QueryRunner,
): Promise<OwnedSessionForShare | null> {
  const res = await query<OwnedSessionForShare>(
    'SELECT id, title, messages FROM client_sessions WHERE id = $1 AND user_id = $2 AND deleted_at IS NULL LIMIT 1',
    [sessionId, `c:${userId}`],
    runner,
  )
  return res.rows[0] ?? null
}
