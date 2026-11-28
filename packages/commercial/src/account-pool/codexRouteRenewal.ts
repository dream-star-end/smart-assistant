import { query, type QueryRunner } from "../db/queries.js";
import { hashRouteToken } from "./groups.js";

const ROUTE_TOKEN_RE = /^[0-9a-f]{64}$/;

/**
 * Slide an active Codex API relay route lease forward by 2h while its owning
 * turn remains live on the bridge. Orphaned or explicitly expired routes stay
 * untouched (`status = 'active' AND expires_at > NOW()`).
 */
export async function renewCodexRouteContext(
  token: string,
  runner?: QueryRunner,
): Promise<boolean> {
  if (!ROUTE_TOKEN_RE.test(token)) return false;
  const res = await query(
    `UPDATE codex_route_contexts
        SET expires_at = GREATEST(expires_at, NOW() + INTERVAL '2 hours')
      WHERE token_hash = $1
        AND status = 'active'
        AND expires_at > NOW()`,
    [hashRouteToken(token)],
    runner,
  );
  return (res.rowCount ?? 0) > 0;
}
