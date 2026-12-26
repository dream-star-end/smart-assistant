import type { Pool } from "pg";

export type ReleaseProbe = { uid: bigint; sessionId: string; clientMessageId: string };
export type ReleaseClaim = { sessionId: string; clientMessageId: string; agentId: string };

// A tick counter resets every time the worker runs. Observe the durable dispatch
// lifetime instead, including claims left by the previous leader. The partial
// open index and the exact message key cover the two branches separately.
export async function readReleaseClaims(pool: Pool, input: ReleaseProbe): Promise<ReleaseClaim[]> {
  const result = await pool.query<ReleaseClaim>(`
    SELECT session_id AS "sessionId", client_message_id AS "clientMessageId", agent_id AS "agentId"
      FROM turn_dispatches
     WHERE user_id=$1::bigint AND status IN ('admitted','accepted','rejecting')
       AND client_message_id LIKE 'lsc-%' AND owner_id='cron-origin:' || client_message_id
    UNION ALL
    SELECT session_id, client_message_id, agent_id FROM turn_dispatches
     WHERE user_id=$1::bigint AND session_id=$2 AND client_message_id=$3
       AND status='terminal' AND owner_id='cron-origin:' || client_message_id
  `, [String(input.uid), input.sessionId, input.clientMessageId]);
  return result.rows;
}
