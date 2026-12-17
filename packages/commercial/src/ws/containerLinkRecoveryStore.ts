import type { SessionSnapshot } from '@openclaude/protocol'
import { inboundSessionKey } from '@openclaude/gateway'
import type { Queryable } from '../dispatch/turnDispatchStore.js'

import { readContainerLinkDispatches } from '../dispatch/turnDispatchStore.js'
export { readContainerLinkDispatches, scanContainerLinkCarriers } from '../dispatch/turnDispatchStore.js'
export type { LinkCarrier, LinkDispatch } from '../dispatch/turnDispatchStore.js'

/** Evidence only: never fabricate a frame or advance the persisted replay cursor. */
export async function recordContainerLinkGap(pool: Queryable, uid: bigint, containerId: number, frame: Record<string, unknown>): Promise<number> {
  if (frame.type !== 'outbound.resume_failed' || typeof frame.sessionKey !== 'string' ||
      !Number.isSafeInteger(frame.from) || !Number.isSafeInteger(frame.to) || Number(frame.from) < 0 || Number(frame.to) < 0) return 0
  const peer = frame.peer as { id?: unknown } | undefined
  if (typeof peer?.id !== 'string') return 0
  const rows = await readContainerLinkDispatches(pool, { uid: String(uid), containerId })
  const matched = rows
    .filter((row) => row.sessionId === peer.id && inboundSessionKey({ agentId: row.agentId, channel: 'webchat', peer: { id: row.sessionId, kind: 'dm' } }) === frame.sessionKey)
  if (matched.length === 0) return 0
  const gap: SessionSnapshot['gap'] = Number(frame.from) > Number(frame.to)
    ? { reason: 'cursor_reset' }
    : { reason: 'sequence_gap', afterSeq: Number(frame.from), beforeSeq: Number(frame.to) + 1 }
  const result = await pool.query(
    `WITH open_dispatch AS (
       SELECT d.* FROM turn_dispatches d
       JOIN unnest($1::uuid[], $4::int[], $5::bigint[]) AS u(dispatch_id, attempt_no, lease_epoch)
         ON d.dispatch_id=u.dispatch_id AND d.attempt_no=u.attempt_no AND d.lease_epoch=u.lease_epoch
       WHERE d.user_id=$2 AND d.agent_container_id=$3
         AND d.status IN ('admitted','accepted') AND d.terminal_at IS NULL FOR UPDATE OF d
     ) INSERT INTO client_session_live_streams
         (stream_key,session_id,user_id,client_message_id,dispatch_id,attempt_no,agent_container_id,source,provenance)
       SELECT 'dispatch:' || dispatch_id::text || ':' || attempt_no,session_id,'c:' || user_id::text,
         client_message_id,dispatch_id,attempt_no,agent_container_id,'gateway',jsonb_build_object('containerLinkGap',$6::jsonb)
         FROM open_dispatch
       ON CONFLICT (stream_key) DO UPDATE SET
         provenance=client_session_live_streams.provenance || EXCLUDED.provenance,updated_at=NOW()
       WHERE client_session_live_streams.user_id=EXCLUDED.user_id
         AND client_session_live_streams.agent_container_id=EXCLUDED.agent_container_id
         AND client_session_live_streams.session_id=EXCLUDED.session_id
         AND client_session_live_streams.projection_source='live'
         AND NOT (client_session_live_streams.provenance ? 'containerLinkGap')`,
    [matched.map((r) => r.dispatchId), String(uid), containerId, matched.map((r) => r.attemptNo), matched.map((r) => r.leaseEpoch), JSON.stringify(gap)],
  )
  return result.rowCount ?? 0
}
