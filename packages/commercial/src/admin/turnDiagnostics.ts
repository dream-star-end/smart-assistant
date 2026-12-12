import type { Pool } from 'pg'
import { withBoundedReadOnly } from '../db/boundedReadOnly.js'
import { timing } from './turnTiming.js'

// Deliberately no message, error text, session-wide trace matching or log access.
// One snapshot, capped fan-out, same owner + dispatch fence as oc-trace.
const RECENT_TURNS = `
WITH recent AS (
  SELECT dispatch_id, user_id, session_id, admitted_at, accepted_at, model, status, attempt_no
    FROM turn_dispatches WHERE user_id=$1::bigint AND session_id=$2
    ORDER BY admitted_at DESC, dispatch_id DESC LIMIT 8
)
SELECT d.dispatch_id, d.user_id::text, d.status, d.model, d.attempt_no,
       d.admitted_at::text, d.accepted_at::text, v.first_visible_at::text,
       v.runtime_source_commit, v.control_plane_commit,
       m.status AS materialization, s.held
  FROM recent d
  LEFT JOIN LATERAL (
    SELECT first_visible_at, runtime_source_commit, control_plane_commit
      FROM turn_traces
     WHERE dispatch_id=d.dispatch_id AND user_id=d.user_id AND first_visible_at IS NOT NULL
     ORDER BY first_visible_at, created_at, trace_id LIMIT 1
  ) v ON true
  LEFT JOIN LATERAL (
    SELECT CASE WHEN bool_or(status='failed') THEN 'failed'
                WHEN bool_and(status='complete') THEN 'complete'
                WHEN count(*)>0 THEN 'pending' END AS status
      FROM turn_tape_materialization_jobs
     WHERE dispatch_id=d.dispatch_id AND session_id=d.session_id AND user_id='c:'||d.user_id::text
  ) m ON true
  LEFT JOIN LATERAL (
    SELECT bool_or(status='held') AS held FROM turn_tape_settlement_jobs
     WHERE dispatch_id=d.dispatch_id AND session_id=d.session_id AND user_id='c:'||d.user_id::text
  ) s ON true
 ORDER BY d.admitted_at DESC, d.dispatch_id DESC`

type TurnRow = {
  dispatch_id: string
  user_id: string
  model: string | null
  status: string
  attempt_no: number
  admitted_at: string
  accepted_at: string | null
  first_visible_at: string | null
  control_plane_commit: string | null
  runtime_source_commit: string | null
  materialization: 'failed' | 'complete' | 'pending' | null
  held: boolean | null
}

export async function readTurnDiagnostics(pool: Pool, owner: string, sessionId: string) {
  const unavailable = { unknown: true, turns: [] } as const
  if (!/^c:[1-9]\d*$/.test(owner)) return unavailable
  try {
    return await withBoundedReadOnly(pool, 1500, async (client) => {
      const { rows } = await client.query<TurnRow>(
        RECENT_TURNS, [owner.slice(2), sessionId],
      )
      const turns = rows.map((d) => {
        const identity = { dispatch_id: d.dispatch_id, user_id: d.user_id }
        const times = timing({
          ...identity, admitted_at: d.admitted_at, accepted_at: d.accepted_at ?? '',
        }, [{
          ...identity, first_visible_at: d.first_visible_at ?? '',
          control_plane_commit: d.control_plane_commit ?? '',
          runtime_source_commit: d.runtime_source_commit ?? '',
        }])
        return {
          dispatchId: d.dispatch_id,
          model: d.model,
          status: d.status,
          attempt: Number(d.attempt_no),
          admittedAt: times.admittedAt,
          admissionMs: times.admittedToAcceptedMs,
          firstVisibleMs: times.acceptedToFirstVisibleMs,
          runtime: times.runtimeCommit,
          host: times.controlPlaneCommit,
          materialization: d.materialization,
          held: d.held,
        }
      })
      return { unknown: false, turns }
    })
  } catch {
    return unavailable
  }
}
