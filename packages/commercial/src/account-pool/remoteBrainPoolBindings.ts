import { getPool } from '../db/index.js'

/** Lane lifecycle evidence on the binding row (running / released / unknown exit). */
export async function recordRemoteLaneState(
  operationId: string,
  state: 'running' | 'released' | 'unknown',
  pool: ReturnType<typeof getPool> = getPool(),
  generation?: string,
): Promise<void> {
  if (!generation) throw new Error('REMOTE_LANE_GENERATION_REQUIRED')
  const saved = await pool.query(
    `UPDATE remote_agent_bindings SET state = $2, updated_at = NOW() WHERE operation_id = $1 AND generation=$3
      AND ($2<>'running' OR state='preparing')`,
    [operationId, state, generation],
  )
  if (state === 'running' && saved.rowCount !== 1) throw new Error('REMOTE_LANE_GENERATION_FENCED')
}

/** Persistent no-effect fence: recovery can release only before this CAS wins. */
export async function recordRemoteStartAttempt(operationId: string, generation: string,
  pool: ReturnType<typeof getPool> = getPool()): Promise<void> {
  const saved = await pool.query(`UPDATE remote_agent_bindings SET remote_start_attempted=TRUE,updated_at=NOW()
    WHERE operation_id=$1 AND generation=$2 AND engine='codex' AND state='running'`, [operationId,generation])
  if (saved.rowCount !== 1) throw new Error('CODEX_REMOTE_START_FENCED')
}

export async function recordRemoteNativeThread(operationId: string, generation: string, nativeThreadId: string,
  pool: ReturnType<typeof getPool> = getPool()): Promise<void> {
  const saved = await pool.query(`UPDATE remote_agent_bindings SET native_session_id=$3,updated_at=NOW()
    WHERE operation_id=$1 AND generation=$2 AND engine='codex' AND state='running'
      AND (native_session_id IS NULL OR native_session_id=$3)`, [operationId,generation,nativeThreadId])
  if (saved.rowCount !== 1) throw new Error('CODEX_NATIVE_THREAD_FENCED')
}

export async function revokeRemoteAgentBinding(
  operationId: string,
  options: { remoteStoppedProven?: boolean; pool?: ReturnType<typeof getPool> } = {},
): Promise<{
  revoked: boolean
  operation_id: string
  state: 'released' | 'unknown' | 'unchanged'
  remoteStoppedProven: boolean
}> {
  const pool = options.pool ?? getPool()
  const remoteStoppedProven = options.remoteStoppedProven === true
  const targetState = remoteStoppedProven ? 'released' : 'unknown'
  const client = await pool.connect()
  try {
    await client.query('BEGIN')
    const res = await client.query(
      `UPDATE remote_agent_bindings
          SET state = $2,
              updated_at = NOW()
        WHERE operation_id = $1 AND state NOT IN ('released', 'unknown')
        RETURNING profile_id, state`,
      [operationId, targetState],
    )
    if (res.rows.length > 0 && remoteStoppedProven) {
      await client.query(
        `UPDATE remote_agent_profiles
            SET hot_slots = GREATEST(0, hot_slots - 1),
                active_slots = GREATEST(0, active_slots - 1),
                updated_at = NOW()
          WHERE id = $1`,
        [res.rows[0]!.profile_id],
      )
    }
    await client.query('COMMIT')
    return {
      revoked: res.rows.length > 0,
      operation_id: operationId,
      state: res.rows.length > 0 ? targetState : 'unchanged',
      remoteStoppedProven,
    }
  } catch (err) {
    try {
      await client.query('ROLLBACK')
    } catch { /* Preserve the original revocation error. */ }
    throw err
  } finally {
    client.release()
  }
}
