import type { Pool } from 'pg'

export interface FailedStartSource {
  model: string
  agent: string
  dispatchId: string
}

/**
 * A first turn that ended as crashed or interrupted with zero-token usage OR an
 * empty `{}` usage object (e.g. a synthetic `SERVICE_RESTART` tape finalized
 * after container teardown without a final usage receipt) leaves no executed
 * source in the tape headers, yet the session still looks like "history exists"
 * to the ordinary reader. This proof is deliberately narrow: the newest tape in
 * the whole session is a finalized zero-token or empty-usage crash/interrupt,
 * an accepted terminal crashed/interrupted dispatch owns it by exact
 * `(dispatch_id, attempt_no, client_message_id)`, and nothing else in the
 * session (tape, usage, archive, other dispatch) proves any other route or
 * unknown history. It only names the unfinished attempt's authoritative route;
 * the caller still never turns it into a numeric context, never reports it as
 * an empty session, and only exempts a continuation on the exact same
 * `(model, agent)` route so real cross-model switches stay fail-closed risk.
 *
 * The NOT EXISTS predicates are whole-session on purpose: the ordinary reader
 * only sees the six newest tapes, while a stale successful tape, an unlinked or
 * cross-model usage row, or a child tape must veto the exemption no matter how
 * far back it sits.
 */
export async function readFailedStartSource(
  pool: Pool,
  uid: string,
  sessionId: string,
  requestId: string,
  tape: {
    tapeId: string
    clientMessageId: string | null
    equivalentModels?: readonly [string, string] | null
  },
): Promise<FailedStartSource | null> {
  if (!tape.clientMessageId) return null
  const row = (
    await pool.query<{
      dispatch_id: string
      tape_sha256: string
      model: string | null
      agent_id: string
      messages: string | null
      prior_failed_client_message_ids?: string[] | null
      prior_zero_crashed_tapes?: Array<{ tapeId?: unknown; tapeSha256?: unknown }> | null
    }>(
      `WITH root AS (
         SELECT t.session_id,t.tape_id,t.agent_id,t.status,t.finalized_at,t.client_message_id,
                t.usage,t.created_at,t.dispatch_id,t.attempt_no,t.tape_sha256
           FROM client_session_turn_tapes t /* model-switch-failed-start */
          WHERE t.session_id=$1 AND t.user_id=$2 AND t.tape_id=$3
            AND t.parent_turn_key IS NULL AND t.continuation_of_turn_key IS NULL
            AND (t.usage->>'model') IS DISTINCT FROM 'gpt-image-2'
       ), candidate AS (
         SELECT * FROM root
          WHERE status IN ('crashed','interrupted') AND finalized_at IS NOT NULL
            AND client_message_id IS NOT NULL
            AND dispatch_id IS NOT NULL AND attempt_no IS NOT NULL
            AND ((root.usage->>'model' IS NOT NULL
                  AND jsonb_typeof(root.usage->'inputTokens')='number' AND (root.usage->>'inputTokens')='0'
                  AND jsonb_typeof(root.usage->'outputTokens')='number' AND (root.usage->>'outputTokens')='0'
                  AND jsonb_typeof(root.usage->'cacheReadTokens')='number' AND (root.usage->>'cacheReadTokens')='0'
                  AND jsonb_typeof(root.usage->'cacheCreationTokens')='number' AND (root.usage->>'cacheCreationTokens')='0')
                 OR root.usage='{}'::jsonb)
       ), failed AS (
         SELECT d.dispatch_id AS dispatch_id,d.model::text AS model,d.agent_id::text AS agent_id
           FROM turn_dispatches d JOIN candidate z ON z.dispatch_id=d.dispatch_id
            AND z.attempt_no=d.attempt_no AND z.client_message_id=d.client_message_id
          WHERE d.user_id=$4::bigint AND d.session_id=$1
            AND d.status='terminal' AND d.outcome IN ('crashed','interrupted') AND d.accepted_at IS NOT NULL
            AND d.agent_id=z.agent_id
            AND d.model IS NOT NULL AND d.model<>'gpt-image-2'
            AND (z.usage='{}'::jsonb OR (d.model=z.usage->>'model' OR d.model=(z.usage->>'model') || '-remote' OR z.usage->>'model'=(d.model) || '-remote'))
          ORDER BY d.attempt_no DESC,d.admitted_at DESC LIMIT 1
       )
       SELECT z.tape_id,z.tape_sha256,f.dispatch_id,f.model,f.agent_id,
              CASE WHEN octet_length(cs.messages)<=4194304 THEN cs.messages ELSE NULL END AS messages,
              COALESCE((
                SELECT array_agg(DISTINCT d3.client_message_id)
                  FROM turn_dispatches d3
                 WHERE d3.user_id=$4::bigint AND d3.session_id=$1
                   AND d3.dispatch_id<>f.dispatch_id
                   AND d3.status='terminal'
                   AND d3.outcome IN ('crashed','interrupted','executed_error','not_accepted')
                   AND ((d3.model=f.model AND d3.agent_id=f.agent_id) OR ($6::text IS NOT NULL AND $7::text IS NOT NULL AND f.model IN ($6::text,$7::text) AND d3.model IN (f.model,$6::text,$7::text) AND d3.agent_id=f.agent_id))
              ), ARRAY[]::text[]) AS prior_failed_client_message_ids,
              COALESCE((
                SELECT jsonb_agg(jsonb_build_object('tapeId', t5.tape_id, 'tapeSha256', t5.tape_sha256))
                  FROM client_session_turn_tapes t5
                 WHERE t5.session_id=$1 AND t5.user_id=$2
                   AND t5.tape_id<>z.tape_id
                   AND t5.status IN ('crashed','interrupted') AND t5.finalized_at IS NOT NULL
                   AND (((t5.usage->>'model' IS NOT NULL
                          AND jsonb_typeof(t5.usage->'inputTokens')='number' AND (t5.usage->>'inputTokens')='0'
                          AND jsonb_typeof(t5.usage->'outputTokens')='number' AND (t5.usage->>'outputTokens')='0'
                          AND jsonb_typeof(t5.usage->'cacheReadTokens')='number' AND (t5.usage->>'cacheReadTokens')='0'
                          AND jsonb_typeof(t5.usage->'cacheCreationTokens')='number' AND (t5.usage->>'cacheCreationTokens')='0')
                         AND (f.model=t5.usage->>'model' OR f.model=(t5.usage->>'model') || '-remote' OR t5.usage->>'model'=(f.model) || '-remote'))
                        OR (t5.usage='{}'::jsonb AND t5.dispatch_id IS NOT NULL AND t5.attempt_no IS NOT NULL AND t5.client_message_id IS NOT NULL AND t5.agent_id=f.agent_id
                            AND EXISTS (SELECT 1 FROM turn_dispatches d_t5 WHERE d_t5.dispatch_id=t5.dispatch_id AND d_t5.attempt_no=t5.attempt_no AND d_t5.client_message_id=t5.client_message_id AND d_t5.user_id=$4::bigint AND d_t5.session_id=$1 AND d_t5.status='terminal' AND d_t5.outcome IN ('crashed','interrupted') AND d_t5.accepted_at IS NOT NULL
                                        AND ((d_t5.model=f.model AND d_t5.agent_id=f.agent_id) OR ($6::text IS NOT NULL AND $7::text IS NOT NULL AND f.model IN ($6::text,$7::text) AND d_t5.model IN (f.model,$6::text,$7::text) AND d_t5.agent_id=f.agent_id)))))
              ), '[]'::jsonb) AS prior_zero_crashed_tapes
         FROM candidate z
         JOIN failed f ON TRUE
         JOIN client_sessions cs ON cs.id=z.session_id AND cs.user_id=$2
        WHERE cs.deleted_at IS NULL
          -- Nothing newer than this tape anywhere in the session (not the six-row window).
          AND NOT EXISTS (SELECT 1 FROM client_session_turn_tapes t4
             WHERE t4.session_id=$1 AND t4.user_id=$2
               AND (t4.created_at,t4.tape_id)>(z.created_at,z.tape_id))
          -- Any child or continuation tape carries model-visible history.
          AND NOT EXISTS (SELECT 1 FROM client_session_turn_tapes t3
             WHERE t3.session_id=$1 AND t3.user_id=$2
               AND (t3.parent_turn_key IS NOT NULL OR t3.continuation_of_turn_key IS NOT NULL))
          -- Every other tape must itself be a finalized same-route zero-token or dispatch-verified empty-usage crash/interrupt.
          AND NOT EXISTS (SELECT 1 FROM client_session_turn_tapes t2
             WHERE t2.session_id=$1 AND t2.user_id=$2 AND t2.tape_id<>z.tape_id
               AND (t2.status IN ('crashed','interrupted') AND t2.finalized_at IS NOT NULL
                    AND (((t2.usage->>'model' IS NOT NULL
                           AND jsonb_typeof(t2.usage->'inputTokens')='number' AND (t2.usage->>'inputTokens')='0'
                           AND jsonb_typeof(t2.usage->'outputTokens')='number' AND (t2.usage->>'outputTokens')='0'
                           AND jsonb_typeof(t2.usage->'cacheReadTokens')='number' AND (t2.usage->>'cacheReadTokens')='0'
                           AND jsonb_typeof(t2.usage->'cacheCreationTokens')='number' AND (t2.usage->>'cacheCreationTokens')='0')
                          AND (f.model=t2.usage->>'model' OR f.model=(t2.usage->>'model') || '-remote' OR t2.usage->>'model'=(f.model) || '-remote'))
                         OR (t2.usage='{}'::jsonb AND t2.dispatch_id IS NOT NULL AND t2.attempt_no IS NOT NULL AND t2.client_message_id IS NOT NULL AND t2.agent_id=f.agent_id
                             AND EXISTS (SELECT 1 FROM turn_dispatches d_t2 WHERE d_t2.dispatch_id=t2.dispatch_id AND d_t2.attempt_no=t2.attempt_no AND d_t2.client_message_id=t2.client_message_id AND d_t2.user_id=$4::bigint AND d_t2.session_id=$1 AND d_t2.status='terminal' AND d_t2.outcome IN ('crashed','interrupted') AND d_t2.accepted_at IS NOT NULL
                                         AND ((d_t2.model=f.model AND d_t2.agent_id=f.agent_id) OR ($6::text IS NOT NULL AND $7::text IS NOT NULL AND f.model IN ($6::text,$7::text) AND d_t2.model IN (f.model,$6::text,$7::text) AND d_t2.agent_id=f.agent_id)))))) IS NOT TRUE)
          -- Archived hot rows are real user-visible history.
          AND NOT EXISTS (SELECT 1 FROM client_session_archive_chunks a
             WHERE a.session_id=$1 AND a.user_id=$2)
          -- Anything billed or executed on another route, or unlinked to this session's
          -- verified same-route unfinished dispatches, vetoes the exemption.
          AND NOT EXISTS (SELECT 1 FROM usage_records u
             WHERE u.session_id=$1 AND u.user_id=$4::bigint
               AND (
                 (u.status<>'success' AND u.input_tokens=0 AND u.output_tokens=0
                   AND u.cache_read_tokens=0 AND u.cache_write_tokens=0)
                 OR (
                   u.dispatch_id IS NOT NULL
                   AND u.model IS NOT NULL AND u.model<>'gpt-image-2'
                   AND (f.model=u.model OR f.model=(u.model) || '-remote' OR u.model=(f.model) || '-remote')
                   AND EXISTS (
                     SELECT 1 FROM turn_dispatches d_u
                      WHERE d_u.dispatch_id=u.dispatch_id
                        AND d_u.user_id=$4::bigint AND d_u.session_id=$1
                        AND d_u.status='terminal'
                        AND d_u.outcome IN ('crashed','interrupted','executed_error')
                        AND d_u.accepted_at IS NOT NULL
                        AND ((d_u.model=f.model AND d_u.agent_id=f.agent_id) OR ($6::text IS NOT NULL AND $7::text IS NOT NULL AND f.model IN ($6::text,$7::text) AND d_u.model IN (f.model,$6::text,$7::text) AND d_u.agent_id=f.agent_id))
                   )
                 )
               ) IS NOT TRUE)
          -- Any other turn's dispatch must be this request (not yet accepted), the same
          -- failed turn, or an earlier terminal unfinished/failed attempt on the exact same
          -- (model, agent_id) route.
          AND NOT EXISTS (SELECT 1 FROM turn_dispatches d2
             WHERE d2.user_id=$4::bigint AND d2.session_id=$1
               AND (d2.dispatch_id=f.dispatch_id
                 OR (d2.client_message_id=$5 AND d2.status='admitted' AND d2.accepted_at IS NULL)
                 OR (d2.status='terminal'
                     AND d2.outcome IN ('crashed','interrupted','executed_error','not_accepted')
                     AND ((d2.model=f.model AND d2.agent_id=f.agent_id) OR ($6::text IS NOT NULL AND $7::text IS NOT NULL AND f.model IN ($6::text,$7::text) AND d2.model IN (f.model,$6::text,$7::text) AND d2.agent_id=f.agent_id)))) IS NOT TRUE)`,
      [
        sessionId,
        `c:${uid}`,
        tape.tapeId,
        uid,
        requestId,
        tape.equivalentModels?.[0] ?? null,
        tape.equivalentModels?.[1] ?? null,
      ],
    )
  ).rows[0]
  if (!row || !row.messages) return null
  let messages: unknown
  try {
    messages = JSON.parse(row.messages)
  } catch {
    return null
  }
  if (!Array.isArray(messages)) return null
  const allowedTapeAnchors = new Map<string, string>([[tape.tapeId, row.tape_sha256]])
  if (Array.isArray(row.prior_zero_crashed_tapes)) {
    for (const entry of row.prior_zero_crashed_tapes) {
      if (
        entry &&
        typeof entry === 'object' &&
        typeof entry.tapeId === 'string' &&
        typeof entry.tapeSha256 === 'string'
      ) {
        allowedTapeAnchors.set(entry.tapeId, entry.tapeSha256)
      }
    }
  }
  const allowedUserIds = new Set<string>([tape.clientMessageId, requestId])
  if (Array.isArray(row.prior_failed_client_message_ids)) {
    for (const id of row.prior_failed_client_message_ids) {
      if (typeof id === 'string' && id.length > 0) allowedUserIds.add(id)
    }
  }
  for (const message of messages) {
    if (!message || typeof message !== 'object') return null
    const m = message as Record<string, unknown>
    // Zero-token failed-start tape anchors and their corresponding user rows (plus the
    // current request) are the only hot entries consecutive zero-token failures can leave.
    if (
      typeof m._turnTapeId === 'string' &&
      allowedTapeAnchors.get(m._turnTapeId) === m._turnTapeSha256 &&
      m._turnTapeComplete === true &&
      m.role === 'assistant' &&
      m._source === 'server' &&
      typeof m.id === 'string' &&
      (m._turnTapeRuntimeManifestSha256 === undefined ||
        (typeof m._turnTapeRuntimeManifestSha256 === 'string' &&
          /^[a-f0-9]{64}$/.test(m._turnTapeRuntimeManifestSha256))) &&
      Object.keys(m).every((key) =>
        [
          'id',
          'ts',
          '_seq',
          'role',
          '_source',
          '_orderSeq',
          '_turnTapeId',
          '_turnTapeSha256',
          '_turnTapeComplete',
          '_turnTapeRecordCount',
          '_turnTapeLogicalRecordCount',
          '_turnTapePhysicalRecordCount',
          '_turnTapeRuntimeManifestSha256',
        ].includes(key),
      )
    )
      continue
    if (
      m.role === 'user' &&
      ((typeof m.id === 'string' && allowedUserIds.has(m.id)) ||
        (typeof m._clientMessageId === 'string' && allowedUserIds.has(m._clientMessageId)))
    )
      continue
    return null
  }
  if (row.model === null) return null
  return { model: row.model, agent: row.agent_id, dispatchId: row.dispatch_id }
}
