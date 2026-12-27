import { query } from '../db/queries.js'
import type { SkillSearchLogRow } from './internalSkillEmbed.js'

/**
 * Best-effort central feedback writer (migration 0086). Fire-and-forget: a
 * logging failure must never affect skill_search, so errors are swallowed.
 */
export function makePgSkillSearchLogger(): (row: SkillSearchLogRow) => void {
  return (row) => {
    void query(
      `INSERT INTO skill_search_log
         (user_id, container_id, raw_query, cleaned_query, method, ok, reason, returned, model, backend_id, dimensions)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8::jsonb, $9, $10, $11)`,
      [
        row.userId,
        row.containerId,
        row.rawQuery.slice(0, 8000),
        row.cleanedQuery.slice(0, 4000),
        row.method,
        row.ok,
        row.reason ?? null,
        JSON.stringify(row.returned),
        row.model,
        row.backendId,
        row.dimensions,
      ],
    ).catch(() => {})
  }
}

export { makePgSkillEmbedCache } from '../db/skillEmbedCachePg.js'
