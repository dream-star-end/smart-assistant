import { query, type QueryRunner } from "../db/queries.js";
import { clampText } from "../db/productFrictionWrites.js";

export {
  type FrictionOutcome,
  type ProductFrictionEvent,
  REMOTE_NATIVE_PROBLEM_CARD_MERGE_WINDOW_MS,
  isRemoteNativeProblemCard,
  extractSessionIdFromProblemCardCorrelation,
  productFrictionEventKey,
  recordProductFrictionEvent,
  transitionProductFrictionEventIfPresent,
} from "../db/productFrictionWrites.js";

export const REMOTE_NATIVE_PROBLEM_CARD_RECOVERY_WINDOW_MS = 30 * 60 * 1000;

/**
 * OCV5-996: Close any active `remote_native_unavailable` problem_card in this
 * session once automatic recovery (or a replacement container turn) succeeds,
 * keeping 24h problem-card recovery metrics accurate.
 */
export async function transitionRecentRemoteNativeProblemCardRecovered(
  input: {
    sessionId: string;
    userId?: bigint | null;
    windowMs?: number;
  },
  runner?: QueryRunner,
): Promise<boolean> {
  const sessionId = clampText(input.sessionId, 96);
  if (!sessionId) return false;
  const windowMs = Math.max(
    1_000,
    Math.trunc(input.windowMs ?? REMOTE_NATIVE_PROBLEM_CARD_RECOVERY_WINDOW_MS),
  );
  const result = await query(
    `UPDATE product_friction_events
        SET outcome = 'recovered',
            recovered_at = COALESCE(recovered_at, NOW()),
            updated_at = NOW()
      WHERE stage = 'problem_card'
        AND LOWER(code) = 'remote_native_unavailable'
        AND session_id = $1
        AND outcome IN ('pending', 'failed')
        AND ($2::bigint IS NULL OR user_id IS NULL OR user_id = $2::bigint)
        AND updated_at >= NOW() - ($3::bigint * INTERVAL '1 millisecond')`,
    [sessionId, input.userId == null ? null : input.userId.toString(), windowMs],
    runner,
  );
  return (result.rowCount ?? 0) > 0;
}
