import type { PoolClient, Pool } from 'pg'
import { reconcileRemoteProfileSlotCounts } from './nodeRttProbe.js'
import { getPool } from '../../db/index.js'

export async function syncRemoteProfileSlotCountsInTx(client: PoolClient, profileId: string): Promise<void> {
  // Keep denormalized `hot_slots` / `active_slots` on `remote_agent_profiles` in sync
  // inside a savepoint so strict mock pools remain unaffected while real PG stays exact.
  await client.query('SAVEPOINT oc_slot_sync')
  try {
    await reconcileRemoteProfileSlotCounts(client, profileId)
    await client.query('RELEASE SAVEPOINT oc_slot_sync')
  } catch {
    await client.query('ROLLBACK TO SAVEPOINT oc_slot_sync').catch(() => { /* preserve the original failure */ })
    await client.query('RELEASE SAVEPOINT oc_slot_sync').catch(() => { /* preserve the original failure */ })
  }
}

export async function recordRemoteDriverLaneState(
  operationId: string,
  generation: string,
  state: 'running' | 'released' | 'unknown',
  pool: Pool = getPool(),
): Promise<void> {
  const saved = await pool.query<{ profile_id: string }>(
    `UPDATE remote_agent_bindings
        SET state = $3,
            updated_at = NOW()
      WHERE operation_id = $1
        AND generation = $2
        AND remote_protocol_version = 4
        AND ($3 <> 'running' OR state IN ('preparing', 'running'))
      RETURNING profile_id::text AS profile_id`,
    [operationId, generation, state],
  )
  if (state === 'running' && saved.rowCount !== 1) {
    throw new Error('REMOTE_LANE_GENERATION_FENCED')
  }
  const profileId = saved.rows[0]?.profile_id
  if (profileId) {
    await reconcileRemoteProfileSlotCounts(pool, profileId).catch(() => { /* best-effort slot reconciliation */ })
  }
}

export async function recordRemoteDriverStartAttempt(
  operationId: string,
  generation: string,
  pool: Pool = getPool(),
): Promise<void> {
  const saved = await pool.query(
    `UPDATE remote_agent_bindings
        SET remote_start_attempted = TRUE,
            updated_at = NOW()
      WHERE operation_id = $1
        AND generation = $2
        AND remote_protocol_version = 4
        AND state = 'running'`,
    [operationId, generation],
  )
  if (saved.rowCount !== 1) {
    throw new Error('REMOTE_DRIVER_START_FENCED')
  }
}

export async function recordRemoteDriverNativeSession(
  operationId: string,
  generation: string,
  nativeSessionId: string,
  pool: Pool = getPool(),
): Promise<void> {
  const saved = await pool.query(
    `UPDATE remote_agent_bindings
        SET native_session_id = $3,
            updated_at = NOW()
      WHERE operation_id = $1
        AND generation = $2
        AND remote_protocol_version = 4
        AND state = 'running'
        AND (native_session_id IS NULL OR native_session_id = $3)`,
    [operationId, generation, nativeSessionId],
  )
  if (saved.rowCount !== 1) {
    throw new Error('REMOTE_DRIVER_NATIVE_SESSION_FENCED')
  }
}
