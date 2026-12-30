import type { Pool } from "pg";

export type ReleaseProbe = { uid: bigint; sessionId: string; clientMessageId: string };
export type ReleaseClaim = { sessionId: string; clientMessageId: string; agentId: string };

// An accepted inbox row can still be rejected from queued. The running
// transition binds turn_key, and a short turn can finish before the key is
// observed. Absence of either positive fact is NEVER permission to replay.
export async function readReleaseStarted(pool: Pool, input: ReleaseProbe & { agentId: string }): Promise<boolean> {
  const result = await pool.query(`
    SELECT 1 FROM turn_dispatches
     WHERE user_id=$1::bigint AND session_id=$2 AND client_message_id=$3 AND agent_id=$4
       AND owner_id='cron-origin:' || client_message_id
       AND ((status='accepted' AND turn_key IS NOT NULL AND turn_key<>'')
         OR (status='terminal' AND outcome='completed'))
  `, [String(input.uid), input.sessionId, input.clientMessageId, input.agentId]);
  return result.rows.length === 1;
}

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
