/**
 * Auto-reclaim orphans left behind by vanished remote containers (OCV5-1019 / OCV5-1022).
 *
 * When a remote (docker) container disappears mid-turn (slot switch, crash, OOM), two
 * durable rows can be stranded:
 *   - `remote_agent_bindings` stuck at `unknown`/`running` with a future `expires_at`
 *     (nothing releases a binding whose container is already gone);
 *   - `request_finalize_journal` stuck `inflight`/`finalizing` with `receipt = null`.
 *
 * Both used to block the dual-slot cutover preflight (`remote_bind_strict` /
 * `block_journal_strict`) and had to be cleaned by hand. The recovery loops in
 * `remoteDriverTurnBilling` handle the journal only when the spool import succeeds,
 * so a missing spool (the usual case once the container is gone) stranded the row
 * forever. Legacy recovery remains DB-only. On selfhost, v4 bindings instead
 * require two independent stop proofs; finance stays with the v4 reconciler.
 *
 * Safety rules (all must hold):
 *   1. the container is definitively gone (`agent_containers.state = 'vanished'` or the
 *      row no longer exists) and has been quiet for `graceMs`;
 *   2. no *open* turn dispatch still references the container;
 *   3. no `usage_records` row exists for the journal (never overwrite settled billing);
 *   4. every journal abort is a CAS on `state IN ('inflight','finalizing')`, so a turn
 *      that recovers between the scan and the update is left untouched.
 */
import type { Pool } from 'pg'
import { reclaimOneVanishedV4Lane } from './vanishedRemoteLaneRecovery.js'

export interface RemoteOrphanReclaimerDeps {
  pool: Pool
  selfhostV5?: boolean
  log?: { warn: (msg: string, meta?: Record<string, unknown>) => void }
}

export interface RemoteOrphanReclaimerOptions {
  /** How long a vanished container must stay quiet before rows are reclaimed. */
  graceMs?: number
  /** Upper bound on rows handled per table per tick. */
  limit?: number
}

export interface RemoteOrphanReclaimerResult {
  journalsAborted: number
  bindingsReleased: number
}

const DEFAULT_GRACE_MS = 10 * 60_000
const DEFAULT_LIMIT = 50
/** Only the driver-v4 journal family is in scope; cc5/codex families keep their own recovery. */
const REMOTE_DRIVER_V4_RECOVERY_MARKER = 'remote-native-v4'

const journalAbortSql = (selfhostV5: boolean) => `/* remote-orphan-reclaimer:journal-abort */
WITH dead AS (
  SELECT j.request_id, j.user_id
    FROM request_finalize_journal j
    LEFT JOIN agent_containers ac
      ON ac.id = j.container_id AND ac.user_id = j.user_id AND ac.runtime_kind = 'docker'
   WHERE j.state IN ('inflight', 'finalizing')
     AND j.ctx->>'remoteNativeBillingRecovery' = $3
     ${selfhostV5 ? `AND NOT EXISTS (
       SELECT 1 FROM remote_agent_bindings b
        WHERE b.uid=j.user_id AND b.state<>'released'
          AND (b.operation_id::text=j.ctx#>>'{remoteDriverV4,scope,operationId}'
               OR b.container_db_id=j.container_id
               OR b.container_db_id::text=j.ctx#>>'{remoteDriverV4,scope,containerDbId}')
     )` : ''}
     AND (
       (ac.id IS NOT NULL AND ac.state = 'vanished')
       OR (
         j.container_id IS NULL
         AND NULLIF(j.ctx#>>'{remoteDriverV4,scope,containerDbId}', '') IS NOT NULL
         AND NOT EXISTS (
           SELECT 1 FROM agent_containers ac2
            WHERE ac2.id = NULLIF(j.ctx#>>'{remoteDriverV4,scope,containerDbId}', '')::bigint
              AND ac2.runtime_kind = 'docker'
              AND ac2.state IN ('active', 'vanished')
         )
       )
     )
     AND COALESCE(ac.updated_at, j.updated_at, j.created_at) <= NOW() - ($1::bigint * INTERVAL '1 millisecond')
     AND NOT EXISTS (
       SELECT 1 FROM turn_dispatches d
        WHERE d.dispatch_id = j.dispatch_id
          AND (d.status <> 'terminal' OR d.terminal_at IS NULL)
     )
     AND NOT EXISTS (
       SELECT 1 FROM usage_records u
        WHERE u.request_id = j.request_id AND u.user_id = j.user_id
     )
   ORDER BY j.updated_at ASC
   LIMIT $2
)
UPDATE request_finalize_journal j
   SET state = 'aborted',
       final_credits = 0,
       failure_code = 'STREAM_FAILED',
       error_msg = 'auto_reclaim:vanished_container',
       updated_at = NOW()
  FROM dead
 WHERE j.request_id = dead.request_id
   AND j.user_id = dead.user_id
   AND j.state IN ('inflight', 'finalizing')
RETURNING j.request_id`

const bindingReleaseSql = (selfhostV5: boolean) => `/* remote-orphan-reclaimer:binding-release */
WITH dead AS (
  SELECT b.operation_id, b.generation${selfhostV5 ? ', b.xmin AS row_version' : ''}
    FROM remote_agent_bindings b
    LEFT JOIN agent_containers ac
      ON ac.id = b.container_db_id AND ac.user_id = b.uid AND ac.runtime_kind = 'docker'
   WHERE b.state <> 'released'
     ${selfhostV5 ? `AND b.remote_protocol_version IN (1,3)
     AND b.backend_kind IS DISTINCT FROM 'remote-driver-v4'
     AND b.recovery_spec->>'version' IS DISTINCT FROM '4'
     AND b.driver_id IS NULL` : ''}
     AND ac.id IS NOT NULL
     AND ac.state = 'vanished'
     AND COALESCE(ac.updated_at, b.updated_at) <= NOW() - ($1::bigint * INTERVAL '1 millisecond')
     AND NOT EXISTS (
       SELECT 1 FROM turn_dispatches d
        WHERE d.user_id = b.uid
          AND (d.status <> 'terminal' OR d.terminal_at IS NULL)
          AND (
            (d.agent_container_id IS NOT NULL AND d.agent_container_id = b.container_db_id)
            OR (
              NULLIF(b.session_key, '') IS NOT NULL
              AND NULLIF(d.session_id, '') IS NOT NULL
              AND (
                b.session_key = d.session_id
                OR right(
                  b.session_key,
                  char_length(regexp_replace(d.session_id, '[^a-zA-Z0-9_-]', '_', 'g')) + 1
                ) = ':' || regexp_replace(d.session_id, '[^a-zA-Z0-9_-]', '_', 'g')
              )
            )
          )
     )
     AND NOT EXISTS (
       SELECT 1 FROM request_finalize_journal j
        WHERE j.user_id = b.uid
          AND j.state IN ('inflight', 'finalizing')
          AND (
            (j.container_id IS NOT NULL AND j.container_id = b.container_db_id)
            OR NULLIF(j.ctx#>>'{remoteDriverV4,scope,containerDbId}', '') = b.container_db_id::text
          )
     )
   ORDER BY b.updated_at ASC
   LIMIT $2
)
UPDATE remote_agent_bindings b
   SET state = 'released',
       updated_at = NOW()
  FROM dead
 WHERE b.operation_id = dead.operation_id
   AND b.generation = dead.generation
   ${selfhostV5 ? 'AND b.xmin = dead.row_version' : ''}
   AND b.state <> 'released'
RETURNING b.operation_id`

/**
 * Abort stranded remote-driver-v4 journals and release bindings whose container has
 * definitively vanished. Idempotent and safe to run on every reconciler tick.
 */
export async function reclaimVanishedContainerOrphans(
  deps: RemoteOrphanReclaimerDeps,
  options: RemoteOrphanReclaimerOptions = {},
): Promise<RemoteOrphanReclaimerResult> {
  const graceMs = Math.max(0, Math.floor(options.graceMs ?? DEFAULT_GRACE_MS))
  const limit = Math.min(500, Math.max(1, Math.floor(options.limit ?? DEFAULT_LIMIT)))
  let journalsAborted = 0
  let bindingsReleased = 0

  try {
    const res = await deps.pool.query<{ request_id: string }>(journalAbortSql(deps.selfhostV5 === true), [
      graceMs,
      limit,
      REMOTE_DRIVER_V4_RECOVERY_MARKER,
    ])
    journalsAborted = res.rowCount ?? res.rows.length
  } catch (err) {
    deps.log?.warn('remote_orphan_reclaimer_journal_failed', {
      err: (err as Error)?.message ?? String(err),
    })
  }

  // Bindings are released *after* journals so an in-flight journal keeps its binding.
  try {
    const res = await deps.pool.query<{ operation_id: string }>(bindingReleaseSql(deps.selfhostV5 === true), [
      graceMs,
      limit,
    ])
    bindingsReleased = res.rowCount ?? res.rows.length
  } catch (err) {
    deps.log?.warn('remote_orphan_reclaimer_binding_failed', {
      err: (err as Error)?.message ?? String(err),
    })
  }

  if (deps.selfhostV5) {
    try {
      bindingsReleased += await reclaimOneVanishedV4Lane(deps.pool, graceMs)
    } catch {
      // Never log a recovery spec, SSH arguments or transport stderr.
      deps.log?.warn('remote_orphan_reclaimer_proof_failed')
    }
  }
  return { journalsAborted, bindingsReleased }
}
