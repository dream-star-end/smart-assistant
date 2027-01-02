import { redactTraceText } from './clusterRunsStore.js'
import { personalBoard } from './officeQueue.js'

interface BoardTicket {
  id: string
  identifier: string
  title: string
  status: string
}

export type ClusterBoardLookup = (
  userId: string,
  identifiers: readonly string[],
) => readonly BoardTicket[] | null

// The personal board has no per-ticket user_id. Only the authenticated single-
// tenant owner may open it. The routes already canonicalize the caller's UID.
export function createClusterBoardLookup(
  ownerUid: string,
  open = personalBoard,
): ClusterBoardLookup {
  return (userId, identifiers) => {
    if (!/^\d+$/.test(ownerUid) || userId !== ownerUid) return null
    try {
      const db = open()
      if (!db) return null
      if (!identifiers.length) return []
      // One statement per snapshot, regardless of the number of links. Return
      // the immutable id as well: a reused identifier must not inherit a link.
      const rows = db
        .prepare<[string], BoardTicket>(`
        SELECT t.id, t.identifier, t.title, t.status
        FROM tb_ticket t JOIN tb_project p ON p.id=t.project_id AND p.archived_at IS NULL
        WHERE t.identifier IN (SELECT value FROM json_each(?))`)
        .all(JSON.stringify(identifiers))
      return rows.map((row) => ({ ...row, title: redactTraceText(row.title, 140) }))
    } catch {
      // Unavailable is not "no matching tickets", nor evidence of resolution.
      return null
    }
  }
}
