/**
 * Selfhost v4: scope recovery to a proven finished operation, not every chat
 * once hosted by the same container. This path never writes a financial row.
 */
import type { Pool } from 'pg'
import type { reconcileRemoteLane } from '../account-pool/remoteLaneRecovery.js'

interface Candidate {
  operation_id: string
  generation: string
  uid: string
  row_version: string
  container_version: string
}

const sameSession = `(d.session_id=b.session_key OR
  right(b.session_key, 1+length(d.session_id)) = ':' || regexp_replace(d.session_id,'[^a-zA-Z0-9_-]','_','g'))`

// A dispatch alone is not provenance: require the exact native operation,
// generation, request, session and vanished Docker identity to agree.
const candidate = `
  SELECT b.operation_id::text, b.generation::text, b.uid::text,
         b.xmin::text AS row_version, ac.xmin::text AS container_version
    FROM remote_agent_bindings b
    JOIN agent_containers ac ON ac.id=b.container_db_id AND ac.user_id=b.uid
   WHERE b.state IN ('running','unknown') AND b.remote_protocol_version=4
     AND b.backend_kind='remote-driver-v4' AND b.recovery_spec->>'version'='4'
     AND ac.runtime_channel='v5' AND ac.runtime_kind='docker' AND ac.state='vanished'
     AND ac.host_id IS NULL AND (ac.host_uuid IS NULL OR EXISTS (
         SELECT 1 FROM compute_hosts h WHERE h.id=ac.host_uuid AND h.name='self'))
     AND COALESCE(NULLIF(ac.docker_id,''),ac.container_internal_id)=b.docker_id
     AND GREATEST(b.updated_at, ac.updated_at) <= NOW()-($1::bigint * INTERVAL '1 millisecond')
     AND NULLIF(b.session_key,'') IS NOT NULL
     AND EXISTS (
       SELECT 1 FROM turn_dispatches d
       JOIN request_finalize_journal j ON j.dispatch_id=d.dispatch_id AND j.user_id=d.user_id
        WHERE d.user_id=b.uid AND d.agent_container_id=b.container_db_id
          AND d.session_id=b.session_key AND d.status='terminal' AND d.terminal_at IS NOT NULL
          AND j.request_id=d.billing_request_id AND j.container_id=ac.id
          AND j.state IN ('committed','aborted') AND j.ctx->>'remoteNativeBillingRecovery'='remote-native-v4'
          AND j.ctx#>>'{remoteDriverV4,scope,operationId}'=b.operation_id::text
          AND j.ctx#>>'{remoteDriverV4,scope,generation}'=b.generation::text
          AND j.ctx#>>'{remoteDriverV4,scope,containerDbId}'=ac.id::text
     )
     AND NOT EXISTS (
       SELECT 1 FROM turn_dispatches d
        WHERE d.user_id=b.uid AND (d.status<>'terminal' OR d.terminal_at IS NULL)
          AND (${sameSession} OR (d.agent_container_id=ac.id AND
               (d.status<>'manual_reconcile' OR d.terminal_at IS NULL
                OR d.producer_fenced_at IS NULL OR NULLIF(d.session_id,'') IS NULL)))
     )
     AND NOT EXISTS (
       SELECT 1 FROM request_finalize_journal j
       LEFT JOIN turn_dispatches d ON d.dispatch_id=j.dispatch_id AND d.user_id=j.user_id
        WHERE j.user_id=b.uid AND j.state IN ('inflight','finalizing')
          AND (j.ctx#>>'{remoteDriverV4,scope,operationId}'=b.operation_id::text
               OR j.ctx#>>'{remoteNative,scope,operationId}'=b.operation_id::text
               OR ${sameSession}
               OR ((j.container_id=ac.id OR j.ctx#>>'{remoteDriverV4,scope,containerDbId}'=ac.id::text)
                   AND NOT COALESCE(j.state='inflight' AND d.agent_container_id=ac.id
                     AND d.status='manual_reconcile' AND d.outcome='interrupted'
                     AND d.producer_fenced_at IS NOT NULL AND d.terminal_at IS NOT NULL
                     AND d.conflict_reason='late_tape_after_fence'
                     AND NULLIF(d.session_id,'') IS NOT NULL AND j.request_id=d.billing_request_id
                     AND j.ctx->>'source'='codex_bridge' AND NOT (j.ctx ? 'remoteNativeBillingRecovery'),FALSE)))
     )
     AND NOT EXISTS (
       SELECT 1 FROM remote_native_threads n
        WHERE n.operation_id=b.operation_id AND n.pending_request_id IS NOT NULL
     )
     AND NOT EXISTS (
       SELECT 1 FROM turn_tape_settlement_jobs s
        WHERE s.user_id='c:'||b.uid::text AND s.session_id=b.session_key AND s.status<>'complete'
     )`

// Bounded in-process cooldown is only a negative hint. A new leader must still
// obtain the DB lock and both proofs. A bad remote cannot starve other lanes.
const retryAfter = new WeakMap<Pool, Map<string, number>>()

export async function reclaimOneVanishedV4Lane(
  pool: Pool,
  graceMs: number,
  proofs?: Parameters<typeof reconcileRemoteLane>[3],
): Promise<number> {
  const cooling = retryAfter.get(pool) ?? new Map<string, number>()
  retryAfter.set(pool, cooling)
  for (const [op, until] of cooling) if (until <= Date.now()) cooling.delete(op)
  const row = (await pool.query<Candidate>(
    `${candidate} AND NOT (b.operation_id=ANY($2::uuid[])) ORDER BY b.updated_at,b.operation_id LIMIT 1`,
    [graceMs, [...cooling.keys()]],
  )).rows[0]
  if (!row) return 0
  const { operation_id: op, generation, uid, row_version, container_version } = row
  const lock = `remote-orphan:${uid}:${op}:${generation}`
  const { reconcileRemoteLane: recover } = await import('../account-pool/remoteLaneRecovery.js')
  const client = await pool.connect()
  let locked = false
  let transaction = false
  let discard = false
  try {
    // Session advisory lock only: no transaction, row locks or finance lock during SSH.
    locked = (await client.query('SELECT pg_try_advisory_lock(hashtextextended($1,0)) AS ok', [lock])).rows[0].ok
    if (!locked) return 0
    const eligible = async (forUpdate: boolean) => {
      const check = await client.query(
        `${candidate} AND b.operation_id=$2 AND b.xmin::text=$3 AND ac.xmin::text=$4
         ${forUpdate ? 'FOR UPDATE OF b, ac SKIP LOCKED' : ''}`,
        [graceMs, op, row_version, container_version],
      )
      return check.rowCount === 1
    }
    if (!(await eligible(false))) return 0
    await recover(client, op, generation, proofs, {
      rowVersion: row_version,
      async beforeRelease() {
        await client.query('BEGIN')
        transaction = true
        // Serialize with remoteDriverTurnBilling.admit, never wait behind it.
        const fence = await client.query('SELECT pg_try_advisory_xact_lock(hashtextextended($1,0)) AS ok', [
          `remote-finance:${uid}:${op}`,
        ])
        if (!fence.rows[0].ok || !(await eligible(true))) throw new Error('REMOTE_ORPHAN_EVIDENCE_CHANGED')
      },
    })
    if (!transaction) return 0
    await client.query('COMMIT')
    transaction = false
    return 1
  } catch (err) {
    if (cooling.size >= 128) cooling.delete(cooling.keys().next().value!)
    cooling.set(op, Date.now() + 10 * 60_000)
    throw err
  } finally {
    try {
      if (transaction) await client.query('ROLLBACK')
      if (locked) await client.query('SELECT pg_advisory_unlock(hashtextextended($1,0))', [lock])
    } catch {
      discard = true
    }
    client.release(discard)
  }
}
