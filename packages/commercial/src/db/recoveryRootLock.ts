/** Session and lineage fences are always acquired in this order on the supplied transaction. */
import type { Queryable } from './queries.js'

export async function lockRecoveryRoot(
  q: Queryable,
  input: { userId: bigint; sessionId: string; rootClientMessageId: string },
): Promise<void> {
  await q.query(
    `SELECT pg_advisory_xact_lock(hashtextextended(
       'oc_recovery_session:' || $1::text || ':' || $2, 0
     ))`,
    [input.userId.toString(), input.sessionId],
  )
  await q.query(
    `SELECT pg_advisory_xact_lock(hashtextextended(
       'oc_recovery:' || $1::text || ':' || $2 || ':' || $3, 0
     ))`,
    [input.userId.toString(), input.sessionId, input.rootClientMessageId],
  )
}
