import type { Pool, PoolClient } from 'pg'

import { AUTOMATIC_TURN_RETRY_LIMIT, normalizeTurnErrorCode } from '@openclaude/protocol'

import {
  isContainerStopFenced,
  isRemoteCarrierFault,
  isRemotePoolModelId,
  listAllFencedContainerIds,
  listCrashFencedContainerIds,
  markContainerCrashFenced,
} from './containerStopFence.js'
import {
  dispatchOcpLifecycle,
  recordOcpDispatchAccepted,
  recordOcpDispatchTerminal,
} from './ocpProcessLifecycleHook.js'
import { noteImageTurnEnd } from './imageHandoffGate.js'
import { durableRetryDelayMs } from './turnControlStore.js'
import type { Queryable } from './turnDispatchStore.js'

/** Fast retry cap when waiting for a crash-fenced container replacement to come online. */
export const CRASH_FENCE_RECOVERY_WAIT_MAX_MS = 5_000

/** Due recovery wakes only an active carrier of a live, same-owner session.
 * Keep the tombstone/tenant JOIN in this recovery-store read, not in WS transport.
 * Both implemented transports are eligible. A recorded dispatch requires its exact
 * id AND kind, except when an ephemeral docker carrier has vanished/been replaced
 * and a new active docker carrier exists for the same user/channel; without a
 * carrier id, uniqueness is across both kinds, never per kind. */
export async function listDueRecoveryCarrierContainers(
  q: Queryable, userId: bigint, channel: string,
): Promise<Array<{ container_id: number }>> {
  const fencedIds = listAllFencedContainerIds().map(String)
  const result = await q.query<{ container_id: number }>(
    `WITH eligible_carriers AS (
       SELECT id,user_id,runtime_kind FROM agent_containers
        WHERE user_id=$1 AND state='active' AND runtime_channel=$2
          AND runtime_kind IN ('docker','desktop')
          AND (runtime_kind <> 'docker' OR update_required = false)
          AND NOT (runtime_kind = 'docker' AND id = ANY($3::bigint[]))
     ) SELECT DISTINCT ac.id::int AS container_id
               FROM turn_recovery_jobs r
               JOIN client_sessions s ON s.id=r.session_id AND s.user_id='c:' || r.user_id::text AND s.deleted_at IS NULL
               LEFT JOIN LATERAL (
                 SELECT d.agent_container_id,d.runtime_kind FROM turn_dispatches d
                  WHERE d.user_id=r.user_id AND d.session_id=r.session_id
                  ORDER BY (d.client_message_id=r.source_client_message_id) DESC NULLS LAST,
                           d.admitted_at DESC, d.dispatch_id DESC LIMIT 1
               ) d ON true
               JOIN eligible_carriers ac ON ac.user_id=r.user_id
                AND ((ac.id=d.agent_container_id AND ac.runtime_kind=d.runtime_kind)
                  OR (d.runtime_kind='docker' AND ac.runtime_kind='docker'
                      AND d.agent_container_id IS NOT NULL
                      AND NOT EXISTS (
                        SELECT 1 FROM eligible_carriers orig
                         WHERE orig.id=d.agent_container_id AND orig.runtime_kind='docker'
                      ))
                  OR (d.agent_container_id IS NULL AND NOT EXISTS (
                    SELECT 1 FROM eligible_carriers other WHERE other.id<>ac.id)))
              WHERE r.user_id=$1 AND r.status IN ('queued','leased') AND r.next_attempt_at<=NOW()
                AND (r.status='queued' OR r.lease_until<NOW())
                AND r.dispatch_id IS NULL
              LIMIT 5`,
    [userId.toString(), channel, fencedIds],
  )
  return (result.rows ?? []).filter((row) => !isContainerStopFenced(row.container_id))
}

/**
 * OCV5-1050: Determines whether a `turn_dispatches` row executed on a remote
 * carrier (`remote-native-v4` / `remoteDriverV4` / `remoteNative`, or a
 * `*-remote` model without a local fallback journal) rather than a local
 * runner inside the user's Docker container.
 */
export async function isRemoteCarrierDispatch(
  q: Queryable,
  dispatchId: string,
  fallbackModel?: string | null,
): Promise<boolean> {
  const row = (
    await q.query<{
      model?: string | null
      is_remote_carrier?: boolean | null
      has_local_journal?: boolean | null
    }>(
      `SELECT d.model,
              EXISTS (
                SELECT 1
                  FROM request_finalize_journal j
                 WHERE j.dispatch_id = d.dispatch_id
                   AND (
                     j.ctx ? 'remoteNativeBillingRecovery'
                     OR j.ctx ? 'remoteDriverV4'
                     OR j.ctx ? 'remoteNative'
                   )
              ) AS is_remote_carrier,
              EXISTS (
                SELECT 1
                  FROM request_finalize_journal j
                 WHERE j.dispatch_id = d.dispatch_id
                   AND NOT (
                     j.ctx ? 'remoteNativeBillingRecovery'
                     OR j.ctx ? 'remoteDriverV4'
                     OR j.ctx ? 'remoteNative'
                   )
              ) AS has_local_journal
         FROM turn_dispatches d
        WHERE d.dispatch_id = $1::uuid
        LIMIT 1`,
      [dispatchId],
    )
  ).rows[0]
  if (row?.is_remote_carrier === true) return true
  if (row?.has_local_journal === true) return false
  return isRemotePoolModelId(row?.model ?? fallbackModel)
}

/**
 * OCV5-995 / OCV5-1050: Immediately fence a docker container that suffered a
 * local `RUNNER_CRASHED` so subsequent admissions, recovery jobs, and carrier
 * probes never re-bind to the dead `agent_container_id`. Desktop virtual
 * containers and remote-carrier/remote-channel failures (e.g.
 * `REMOTE_HOST_CONTROL_FAILED`, `REMOTE_RELAY_FENCED`, or remote-pool turns)
 * are never crash-fenced.
 */
export async function fenceCrashedDockerContainerForTurn(
  q: Queryable,
  input: {
    uid: bigint
    sessionId: string
    clientMessageId: string
    errorCode: string
    errorDetail?: string | null
    errorDetails?: ReadonlyArray<string | null | undefined>
  },
): Promise<number | null> {
  if (normalizeTurnErrorCode(input.errorCode) !== 'runner_crashed') return null
  if (isRemoteCarrierFault(input.errorCode, input.errorDetail, ...(input.errorDetails ?? []))) {
    return null
  }
  const row = (
    await q.query<{
      agent_container_id: string | number | null
      runtime_kind: string | null
      model?: string | null
      is_remote_carrier?: boolean | null
      has_local_journal?: boolean | null
    }>(
      `SELECT d.agent_container_id,
              d.runtime_kind,
              d.model,
              EXISTS (
                SELECT 1
                  FROM request_finalize_journal j
                 WHERE j.dispatch_id = d.dispatch_id
                   AND (
                     j.ctx ? 'remoteNativeBillingRecovery'
                     OR j.ctx ? 'remoteDriverV4'
                     OR j.ctx ? 'remoteNative'
                   )
              ) AS is_remote_carrier,
              EXISTS (
                SELECT 1
                  FROM request_finalize_journal j
                 WHERE j.dispatch_id = d.dispatch_id
                   AND NOT (
                     j.ctx ? 'remoteNativeBillingRecovery'
                     OR j.ctx ? 'remoteDriverV4'
                     OR j.ctx ? 'remoteNative'
                   )
              ) AS has_local_journal
         FROM turn_dispatches d
        WHERE d.user_id = $1 AND d.session_id = $2 AND d.client_message_id = $3
          AND d.agent_container_id IS NOT NULL
        ORDER BY d.admitted_at DESC, d.attempt_no DESC, d.dispatch_id DESC
        LIMIT 1`,
      [input.uid.toString(), input.sessionId, input.clientMessageId],
    )
  ).rows[0]
  if (!row || row.runtime_kind === 'desktop') return null
  if (row.is_remote_carrier === true) return null
  if (isRemotePoolModelId(row.model) && row.has_local_journal !== true) return null
  const containerId = Number(row.agent_container_id)
  if (!Number.isInteger(containerId) || containerId <= 0) return null
  markContainerCrashFenced(containerId, 'runner_crashed')
  return containerId
}

/**
 * OCV5-995: Returns true when the user has a due recovery job blocked because
 * their active docker container is currently crash-fenced, allowing the
 * recovery scheduler to trigger fast replacement provisioning.
 */
export async function hasCrashFencedDueRecoveryCarrier(
  q: Queryable,
  userId: bigint,
  channel: string,
): Promise<boolean> {
  const crashedIds = listCrashFencedContainerIds()
  if (crashedIds.length === 0) return false
  const result = await q.query<{ ok: number }>(
    `SELECT 1 AS ok
       FROM turn_recovery_jobs r
       JOIN client_sessions s
         ON s.id=r.session_id AND s.user_id='c:' || r.user_id::text AND s.deleted_at IS NULL
      WHERE r.user_id=$1 AND r.status IN ('queued','leased') AND r.next_attempt_at<=NOW()
        AND (r.status='queued' OR r.lease_until<NOW())
        AND r.dispatch_id IS NULL
        AND EXISTS (
          SELECT 1 FROM agent_containers ac
           WHERE ac.user_id=$1 AND ac.state='active' AND ac.runtime_channel=$2
             AND ac.runtime_kind='docker' AND ac.id = ANY($3::bigint[])
        )
      LIMIT 1`,
    [userId.toString(), channel, crashedIds.map(String)],
  )
  return (result.rowCount ?? 0) > 0
}

export interface AutomaticRecoveryJobInput {
  /** Absent for restart handoffs proven never executed. */
  retryAt?: number
  userId: bigint
  sessionId: string
  rootClientMessageId: string
  sourceClientMessageId: string
  /** Finalized turn key, or dispatch:<uuid>:<attempt> for a rejected-inbox proof. */
  sourceTurnKey: string
  errorCode: string
  recoveryMode: 'replay' | 'checkpoint'
  semanticRecoveryAttempt: number
  request: Record<string, unknown>
  /** Legacy column name: SHA256 of the tape, or the exact dispatch rejection proof. */
  tapeSha256: string
}

export interface ClaimedRecoveryJob {
  jobId: string
  userId: bigint
  sessionId: string
  rootClientMessageId: string
  sourceClientMessageId: string
  sourceTurnKey: string
  errorCode: string
  recoveryMode: 'replay' | 'checkpoint'
  semanticRecoveryAttempt: number
  transportWaitAttempt: number
  request: Record<string, unknown>
  leaseOwner: string
  leaseEpoch: number
}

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

/** Called from the lossless-tape finalize transaction. The immutable terminal
 * tape and its next recovery job therefore become visible atomically. */
export async function enqueueAutomaticRecoveryJob(
  q: Queryable,
  input: AutomaticRecoveryJobInput,
): Promise<boolean> {
  if (
    !Number.isSafeInteger(input.semanticRecoveryAttempt) ||
    input.semanticRecoveryAttempt < 1 ||
    input.semanticRecoveryAttempt > AUTOMATIC_TURN_RETRY_LIMIT
  ) return false
  await lockRecoveryRoot(q, input)
  const result = await q.query(
    `INSERT INTO turn_recovery_jobs (
       user_id,session_id,root_client_message_id,source_client_message_id,
       source_turn_key,error_code,recovery_mode,semantic_recovery_attempt,
       request_json,tape_sha256,next_attempt_at
     )
     SELECT $1,$2,$3,$4,$5,$6,$7,$8,$9::jsonb,$10,COALESCE($11::timestamptz,NOW())
     WHERE NOT EXISTS (
        SELECT 1 FROM turn_control_requests c
         WHERE c.user_id=$1 AND c.session_id=$2 AND c.kind='stop'
           AND c.root_client_message_id=$3
      )
       AND NOT EXISTS (
         SELECT 1 FROM turn_recovery_jobs p
          WHERE p.user_id=$1 AND p.session_id=$2 AND p.root_client_message_id=$3
            AND p.status='paused' AND p.pause_reason='automatic_silent_no_progress'
       )
     ON CONFLICT (user_id,session_id,root_client_message_id,semantic_recovery_attempt)
       DO NOTHING`,
    [
      input.userId.toString(), input.sessionId, input.rootClientMessageId,
      input.sourceClientMessageId, input.sourceTurnKey, input.errorCode,
      input.recoveryMode, input.semanticRecoveryAttempt,
      JSON.stringify(input.request), input.tapeSha256, input.retryAt ? new Date(input.retryAt) : null,
    ],
  )
  return result.rowCount === 1
}

/** Dispatch-proof replay preserves exact JSON bytes (including NUL escapes),
 * while leaving clientMessageId queryable by Stop/refund SQL. Legacy tape
 * recovery rows keep their ordinary request_json representation. */
export function decodeRecoveryRequest(stored: Record<string, unknown>, source: string): Record<string, unknown> {
  if (!source.startsWith('dispatch:') || stored._admissionRestartWireVersion !== 1) return stored
  if (typeof stored._admissionRestartWire !== 'string') throw new Error('invalid admission restart wire')
  const request: unknown = JSON.parse(Buffer.from(stored._admissionRestartWire, 'base64').toString('utf8'))
  if (!request || typeof request !== 'object' || Array.isArray(request) ||
      (request as Record<string, unknown>).clientMessageId !== stored.clientMessageId) {
    throw new Error('admission restart wire identity mismatch')
  }
  return request as Record<string, unknown>
}

export async function claimDueRecoveryJobs(
  pool: Pool,
  input: { userId: bigint; ownerId: string; leaseMs: number; limit?: number },
): Promise<ClaimedRecoveryJob[]> {
  const limit = Math.max(1, Math.min(20, Math.trunc(input.limit ?? 4)))
  const result = await pool.query<{
    job_id: string
    user_id: string
    session_id: string
    root_client_message_id: string
    source_client_message_id: string
    source_turn_key: string
    error_code: string
    recovery_mode: 'replay' | 'checkpoint'
    semantic_recovery_attempt: number
    transport_wait_attempt: number
    request_json: Record<string, unknown>
    lease_epoch: string
  }>(
    `WITH due AS (
       SELECT candidate.job_id
         FROM turn_recovery_jobs candidate
        WHERE candidate.user_id=$1 AND candidate.status IN ('queued','leased','sent')
          AND candidate.next_attempt_at<=NOW()
          AND (candidate.status='queued' OR candidate.lease_until<NOW())
          AND NOT EXISTS (
            SELECT 1 FROM turn_dispatches bound
             WHERE bound.dispatch_id=candidate.dispatch_id
               AND bound.attempt_no=candidate.dispatch_attempt_no
               AND bound.status<>'admitted'
          )
          AND NOT EXISTS (
            SELECT 1 FROM turn_recovery_jobs paused
             WHERE paused.user_id=candidate.user_id
               AND paused.session_id=candidate.session_id
               AND paused.root_client_message_id=candidate.root_client_message_id
               AND paused.status='paused'
               AND paused.pause_reason='automatic_silent_no_progress'
          )
        ORDER BY created_at
        FOR UPDATE SKIP LOCKED
        LIMIT $4
     )
     UPDATE turn_recovery_jobs j
        SET status='leased',lease_owner=$2,lease_epoch=j.lease_epoch+1,
            lease_until=NOW()+($3::bigint * INTERVAL '1 millisecond'),updated_at=NOW()
       FROM due WHERE j.job_id=due.job_id
     RETURNING j.job_id,j.user_id::text,j.session_id,j.root_client_message_id,
               j.source_client_message_id,j.source_turn_key,j.error_code,j.recovery_mode,
               j.semantic_recovery_attempt,j.transport_wait_attempt,j.request_json,
               j.lease_epoch::text`,
    [input.userId.toString(), input.ownerId, Math.max(5_000, Math.trunc(input.leaseMs)), limit],
  )
  return result.rows.map((row) => ({
    jobId: row.job_id,
    userId: BigInt(row.user_id),
    sessionId: row.session_id,
    rootClientMessageId: row.root_client_message_id,
    sourceClientMessageId: row.source_client_message_id,
    sourceTurnKey: row.source_turn_key,
    errorCode: row.error_code,
    recoveryMode: row.recovery_mode,
    semanticRecoveryAttempt: row.semantic_recovery_attempt,
    transportWaitAttempt: row.transport_wait_attempt,
    request: decodeRecoveryRequest(row.request_json, row.source_turn_key),
    leaseOwner: input.ownerId,
    leaseEpoch: Number(row.lease_epoch),
  }))
}

/** Admission transaction fence. A Stop that won the same root advisory lock
 * makes this fail before a new dispatch can be authored. */
export async function bindRecoveryJobDispatch(
  q: Queryable,
  input: {
    jobId: string
    userId: bigint
    sessionId: string
    rootClientMessageId: string
    semanticRecoveryAttempt: number
    leaseOwner: string
    leaseEpoch: number
    dispatchId: string
    dispatchAttemptNo: number
  },
): Promise<boolean> {
  await lockRecoveryRoot(q, input)
  const result = await q.query(
    `UPDATE turn_recovery_jobs
        SET dispatch_id=$8,dispatch_attempt_no=$9,updated_at=NOW()
      WHERE job_id=$1 AND user_id=$2 AND session_id=$3
        AND root_client_message_id=$4 AND semantic_recovery_attempt=$5
        AND status='leased' AND lease_owner=$6 AND lease_epoch=$7
        AND NOT EXISTS (
          SELECT 1 FROM turn_control_requests c
           WHERE c.user_id=$2 AND c.session_id=$3 AND c.kind='stop'
             AND c.root_client_message_id=$4
        )
        AND NOT EXISTS (
          SELECT 1 FROM turn_recovery_jobs p
           WHERE p.user_id=$2 AND p.session_id=$3 AND p.root_client_message_id=$4
             AND p.status='paused' AND p.pause_reason='automatic_silent_no_progress'
        )`,
    [
      input.jobId, input.userId.toString(), input.sessionId, input.rootClientMessageId,
      input.semanticRecoveryAttempt, input.leaseOwner, input.leaseEpoch,
      input.dispatchId, input.dispatchAttemptNo,
    ],
  )
  return result.rowCount === 1
}

/** The semantic attempt commits only here, after the embedded gateway has
 * durably admitted the dispatch. Pre-forward/transport waits never advance it. */
export async function markRecoveryContainerReceipt(
  pool: Pool,
  input: { dispatchId: string; dispatchAttemptNo: number; expectedDispatchLeaseEpoch: number },
): Promise<boolean> {
  const result = await pool.query(
    `WITH accepted AS (
       UPDATE turn_dispatches
          SET status='accepted',accepted_at=COALESCE(accepted_at,clock_timestamp()),
              last_attempt_at=clock_timestamp()
        WHERE dispatch_id=$1 AND attempt_no=$2 AND status='admitted' AND lease_epoch=$3
        RETURNING dispatch_id
     ), authoritative AS (
       SELECT dispatch_id FROM accepted
       UNION ALL
       SELECT dispatch_id FROM turn_dispatches
        WHERE dispatch_id=$1 AND attempt_no=$2 AND status='accepted' AND lease_epoch=$3
     )
     UPDATE turn_recovery_jobs
        SET status='forwarded',container_receipt_at=COALESCE(container_receipt_at,NOW()),
            lease_owner=NULL,lease_until=NULL,updated_at=NOW()
      WHERE dispatch_id=$1 AND dispatch_attempt_no=$2 AND status IN ('leased','sent')
        AND EXISTS (SELECT 1 FROM authoritative)`,
    [input.dispatchId, input.dispatchAttemptNo, input.expectedDispatchLeaseEpoch],
  )
  if (result.rowCount === 1) {
    await dispatchOcpLifecycle(pool, input.dispatchId, () =>
      recordOcpDispatchAccepted(pool, {
        dispatchId: input.dispatchId,
        leaseEpoch: input.expectedDispatchLeaseEpoch,
      }),
    )
    return true
  }
  return false
}

/** Hold the exact recovery root and job row across the synchronous websocket
 * enqueue. A Stop that committed first makes the SELECT fail; a Stop that
 * arrives later observes status=sent and cancels runtime work without falsely
 * declaring the already-enqueued dispatch not accepted. */
export async function forwardRecoveryUnderRootFence(
  pool: Pool,
  input: {
    job: ClaimedRecoveryJob
    dispatchId: string
    dispatchAttemptNo: number
    dispatchOwner: string
    dispatchLeaseEpoch: number
  },
  forward: () => boolean,
): Promise<boolean> {
  const client: PoolClient = await pool.connect()
  try {
    await client.query('BEGIN')
    await lockRecoveryRoot(client, input.job)
    const eligible = await client.query(
      `SELECT j.job_id
         FROM turn_recovery_jobs j
         JOIN turn_dispatches d
           ON d.dispatch_id=j.dispatch_id AND d.attempt_no=j.dispatch_attempt_no
        WHERE j.job_id=$1 AND j.user_id=$2 AND j.session_id=$3
          AND j.root_client_message_id=$4
          AND j.semantic_recovery_attempt=$5
          AND j.status='leased' AND j.lease_owner=$6 AND j.lease_epoch=$7
          AND d.dispatch_id=$8 AND d.attempt_no=$9
          AND d.status='admitted' AND d.owner_id=$10 AND d.lease_epoch=$11
          AND NOT EXISTS (
            SELECT 1 FROM turn_control_requests c
             WHERE c.user_id=j.user_id AND c.session_id=j.session_id
               AND c.kind='stop' AND c.root_client_message_id=j.root_client_message_id
          )
          AND NOT EXISTS (
            SELECT 1 FROM turn_recovery_jobs p
             WHERE p.user_id=j.user_id AND p.session_id=j.session_id
               AND p.root_client_message_id=j.root_client_message_id
               AND p.status='paused' AND p.pause_reason='automatic_silent_no_progress'
          )
        FOR UPDATE OF j,d`,
      [
        input.job.jobId,
        input.job.userId.toString(),
        input.job.sessionId,
        input.job.rootClientMessageId,
        input.job.semanticRecoveryAttempt,
        input.job.leaseOwner,
        input.job.leaseEpoch,
        input.dispatchId,
        input.dispatchAttemptNo,
        input.dispatchOwner,
        input.dispatchLeaseEpoch,
      ],
    )
    if (eligible.rowCount !== 1 || !forward()) {
      await client.query('ROLLBACK')
      return false
    }
    const sent = await client.query(
      `UPDATE turn_recovery_jobs
          SET status='sent',updated_at=NOW()
        WHERE job_id=$1 AND status='leased' AND lease_owner=$2 AND lease_epoch=$3`,
      [input.job.jobId, input.job.leaseOwner, input.job.leaseEpoch],
    )
    if (sent.rowCount !== 1) {
      await client.query('ROLLBACK')
      return false
    }
    await client.query('COMMIT')
    return true
  } catch (error) {
    await client.query('ROLLBACK').catch(() => {})
    throw error
  } finally {
    client.release()
  }
}

export async function releaseRecoveryForTransportWait(
  pool: Pool,
  job: Pick<ClaimedRecoveryJob, 'jobId' | 'leaseOwner' | 'leaseEpoch' | 'transportWaitAttempt'>,
  retryAfterMs = 0,
  maxDelayMs?: number,
): Promise<boolean> {
  const waitAttempt = job.transportWaitAttempt + 1
  const rawDelay = durableRetryDelayMs(waitAttempt, retryAfterMs)
  const delayMs =
    maxDelayMs !== undefined ? Math.min(rawDelay, Math.max(500, Math.trunc(maxDelayMs))) : rawDelay
  const result = await pool.query(
    `UPDATE turn_recovery_jobs
        SET status='queued',lease_owner=NULL,lease_until=NULL,
            transport_wait_attempt=transport_wait_attempt+1,
            next_attempt_at=NOW()+($4::bigint * INTERVAL '1 millisecond'),updated_at=NOW()
      WHERE job_id=$1 AND status='leased' AND lease_owner=$2 AND lease_epoch=$3
        AND dispatch_id IS NULL`,
    [job.jobId, job.leaseOwner, job.leaseEpoch, delayMs],
  )
  return result.rowCount === 1
}

/** OCV5-391: a definitive refusal of a scheduler replay (model not authorized or retired, no
 * credits, agent gone, a recovery lineage conflict) can never succeed by waiting. The job stops
 * (`paused`, reason `refused:<code>`) instead of returning to the queue every five minutes for
 * as long as the user keeps a page open. Only transport failures go back to the queue. */
export async function pauseRecoveryForRefusal(
  pool: Pool,
  job: Pick<ClaimedRecoveryJob, 'jobId' | 'leaseOwner' | 'leaseEpoch'>,
  reason: string,
): Promise<boolean> {
  const pauseReason = `refused:${reason}`.replace(/[^A-Za-z0-9_:.-]/g, '_').slice(0, 96)
  const result = await pool.query(
    `UPDATE turn_recovery_jobs
        SET status='paused',pause_reason=$4,terminal_outcome='interrupted',
            lease_owner=NULL,lease_until=NULL,updated_at=NOW()
      WHERE job_id=$1 AND status='leased' AND lease_owner=$2 AND lease_epoch=$3
        AND dispatch_id IS NULL`,
    [job.jobId, job.leaseOwner, job.leaseEpoch, pauseReason],
  )
  return result.rowCount === 1
}

/** Atomically unwind scheduler ownership after a send-unknown failure before
 * the container's durable receipt. The dispatch row/id/attempt/request hash
 * deliberately remain intact: takeover reuses that exact envelope, and the
 * Gateway durable inbox turns a duplicate physical send into a receipt rather
 * than a second execution. If the receipt already won (dispatch is no longer
 * `admitted`), both updates no-op and the semantic attempt remains committed. */
export async function releaseRecoveryPreReceipt(
  pool: Pool,
  input: {
    job: Pick<
      ClaimedRecoveryJob,
      'jobId' | 'leaseOwner' | 'leaseEpoch' | 'transportWaitAttempt'
    >
    dispatchId: string
    dispatchOwner: string
    dispatchLeaseEpoch: number
    retryAfterMs?: number
    maxDelayMs?: number
  },
): Promise<boolean> {
  const waitAttempt = input.job.transportWaitAttempt + 1
  const rawDelay = durableRetryDelayMs(waitAttempt, input.retryAfterMs ?? 0)
  const delayMs =
    input.maxDelayMs !== undefined
      ? Math.min(rawDelay, Math.max(500, Math.trunc(input.maxDelayMs)))
      : rawDelay
  const result = await pool.query(
    `WITH released AS (
       UPDATE turn_dispatches
          SET owner_id=NULL,lease_until=NULL,last_attempt_at=clock_timestamp()
        WHERE dispatch_id=$1 AND status='admitted' AND owner_id=$2 AND lease_epoch=$3
        RETURNING dispatch_id
     )
     UPDATE turn_recovery_jobs j
        SET status='queued',lease_owner=NULL,lease_until=NULL,
            transport_wait_attempt=j.transport_wait_attempt+1,
            next_attempt_at=NOW()+($7::bigint * INTERVAL '1 millisecond'),updated_at=NOW()
      WHERE j.job_id=$4 AND j.status IN ('leased','sent') AND j.lease_owner=$5 AND j.lease_epoch=$6
        AND j.dispatch_id=$1 AND EXISTS (SELECT 1 FROM released)`,
    [
      input.dispatchId,
      input.dispatchOwner,
      input.dispatchLeaseEpoch,
      input.job.jobId,
      input.job.leaseOwner,
      input.job.leaseEpoch,
      delayMs,
    ],
  )
  return result.rowCount === 1
}

/** OCV5-391: the bound-dispatch counterpart of pauseRecoveryForRefusal. A refusal found after
 * the job's dispatch was admitted (Codex/Cursor/ZCode authority, credits, frame size) ends that
 * dispatch as not_accepted and pauses the job in one statement, under the same lease fences as
 * releaseRecoveryPreReceipt; otherwise the pre-forward failure would re-queue it. */
export async function pauseRecoveryPreReceipt(
  pool: Pool,
  input: {
    job: Pick<ClaimedRecoveryJob, 'jobId' | 'leaseOwner' | 'leaseEpoch'>
    dispatchId: string
    dispatchOwner: string
    dispatchLeaseEpoch: number
    reason: string
  },
): Promise<boolean> {
  const pauseReason = `refused:${input.reason}`.replace(/[^A-Za-z0-9_:.-]/g, '_').slice(0, 96)
  const result = await pool.query<{ agent_container_id: string | null }>(
    `WITH ended AS (
       UPDATE turn_dispatches
          SET status='terminal',outcome='not_accepted',failure_code=$7,
              terminal_at=COALESCE(terminal_at,clock_timestamp()),last_attempt_at=clock_timestamp(),
              lease_until=NULL
        WHERE dispatch_id=$1 AND status='admitted' AND owner_id=$2 AND lease_epoch=$3
        RETURNING dispatch_id,agent_container_id
     )
     UPDATE turn_recovery_jobs j
        SET status='paused',pause_reason=$7,terminal_outcome='interrupted',
            lease_owner=NULL,lease_until=NULL,updated_at=NOW()
      WHERE j.job_id=$4 AND j.status IN ('leased','sent') AND j.lease_owner=$5 AND j.lease_epoch=$6
        AND j.dispatch_id=$1 AND EXISTS (SELECT 1 FROM ended)
     RETURNING (SELECT agent_container_id FROM ended) AS agent_container_id`,
    [
      input.dispatchId,
      input.dispatchOwner,
      input.dispatchLeaseEpoch,
      input.job.jobId,
      input.job.leaseOwner,
      input.job.leaseEpoch,
      pauseReason,
    ],
  )
  if (result.rowCount === 1) {
    // No final frame is sent for a refused pre-receipt recovery.
    const id = Number(result.rows[0]?.agent_container_id)
    if (Number.isSafeInteger(id) && id > 0) noteImageTurnEnd(id, 'headless')
    await dispatchOcpLifecycle(pool, input.dispatchId, () =>
      recordOcpDispatchTerminal(pool, {
        dispatchId: input.dispatchId,
        expectedEpoch: input.dispatchLeaseEpoch,
        outcome: 'not_accepted',
        failureCode: pauseReason,
      }),
    )
    return true
  }
  return false
}

export type RecoveryJobTerminalRow = {
  rootClientMessageId: string
  errorCode: string
  semanticAttempt: number
  status: 'completed' | 'paused' | 'cancelled'
  pauseReason: string | null
}

function mapRecoveryJobTerminalRows(
  rows: Array<{
    root_client_message_id: string
    error_code: string | null
    semantic_recovery_attempt: number | string
    status: string
    pause_reason: string | null
  }>,
): RecoveryJobTerminalRow[] {
  const allowed = new Set<RecoveryJobTerminalRow['status']>(['completed', 'paused', 'cancelled'])
  const mapped: RecoveryJobTerminalRow[] = []
  for (const row of rows) {
    if (!allowed.has(row.status as RecoveryJobTerminalRow['status'])) continue
    mapped.push({
      rootClientMessageId: row.root_client_message_id,
      errorCode: row.error_code ?? '',
      semanticAttempt: Number(row.semantic_recovery_attempt),
      status: row.status as RecoveryJobTerminalRow['status'],
      pauseReason: row.pause_reason,
    })
  }
  return mapped
}

/** OCV5-377: a recovery dispatch the container received but refused (e.g. the
 * session was held on IDLE_HISTORY_PENDING) ends not_accepted and writes no
 * tape, so its forwarded job never settled — only a sealed tape settles one,
 * and a user Stop cancels only queued/leased/sent — and the turn showed
 * "retrying" forever. Pause it instead: no automatic re-dispatch loop; the
 * session takes the user's next message. Returns the number of jobs paused. */
export async function pauseRecoveryJobsForRefusedDispatches(
  q: Queryable,
  input: { limit?: number } = {},
): Promise<number> {
  const result = await q.query(
    `UPDATE turn_recovery_jobs j
        SET status='paused',pause_reason='dispatch_not_accepted',terminal_outcome='interrupted',
            lease_owner=NULL,lease_until=NULL,updated_at=NOW()
      WHERE j.job_id IN (
        SELECT r.job_id FROM turn_recovery_jobs r
          JOIN turn_dispatches d
            ON d.dispatch_id::text=r.dispatch_id::text AND d.attempt_no=r.dispatch_attempt_no
         WHERE r.status='forwarded' AND d.status='terminal' AND d.outcome='not_accepted'
         ORDER BY r.updated_at
         LIMIT $1)
        AND j.status='forwarded'`,
    [input.limit ?? 100],
  )
  return result.rowCount ?? 0
}

export async function settleRecoveryJobForTape(
  q: Queryable,
  input: { userId: bigint; sessionId: string; clientMessageId: string; outcome: 'completed' | 'interrupted' | 'crashed' },
): Promise<RecoveryJobTerminalRow[]> {
  const result = await q.query(
    `UPDATE turn_recovery_jobs
        SET status=CASE
              WHEN $4='completed' THEN 'completed'
              WHEN semantic_recovery_attempt >= $5 THEN 'paused'
              ELSE 'completed'
            END,
            terminal_outcome=$4,
            pause_reason=CASE
              WHEN $4<>'completed' AND semantic_recovery_attempt >= $5
                THEN 'automatic_retry_exhausted'
              ELSE pause_reason
            END,
            lease_owner=NULL,
            lease_until=NULL,
            updated_at=NOW()
      WHERE user_id=$1 AND session_id=$2
        AND (
          request_json->>'clientMessageId'=$3
          OR ($4='completed' AND source_client_message_id<>$3)
        )
        AND status IN ('queued','leased','sent','forwarded')
      RETURNING root_client_message_id, error_code, semantic_recovery_attempt, status, pause_reason`,
    [input.userId.toString(), input.sessionId, input.clientMessageId, input.outcome, AUTOMATIC_TURN_RETRY_LIMIT],
  )
  return mapRecoveryJobTerminalRows(result.rows as Array<{
    root_client_message_id: string
    error_code: string | null
    semantic_recovery_attempt: number | string
    status: string
    pause_reason: string | null
  }>)
}

/** Persist the no-progress circuit breaker on the exact recovery lineage.
 * The current semantic attempt becomes the durable paused receipt; any
 * descendant authored by an older concurrent master is cancelled under the
 * same root advisory lock. */
export async function pauseSilentRecoveryLineage(
  q: Queryable,
  input: {
    userId: bigint
    sessionId: string
    rootClientMessageId: string
    currentAttempt: number
    terminalOutcome: 'completed' | 'interrupted' | 'crashed'
  },
): Promise<RecoveryJobTerminalRow[]> {
  if (!Number.isSafeInteger(input.currentAttempt) || input.currentAttempt < 1) return []
  await lockRecoveryRoot(q, input)
  const result = await q.query(
    `UPDATE turn_recovery_jobs
        SET status=CASE
              WHEN semantic_recovery_attempt=$4 THEN 'paused'
              ELSE 'cancelled'
            END,
            pause_reason='automatic_silent_no_progress',
            terminal_outcome=CASE
              WHEN semantic_recovery_attempt=$4 THEN $5
              ELSE terminal_outcome
            END,
            lease_owner=NULL,lease_until=NULL,updated_at=NOW()
      WHERE user_id=$1 AND session_id=$2 AND root_client_message_id=$3
        AND semantic_recovery_attempt >= $4
        AND status <> 'cancelled'
      RETURNING root_client_message_id, error_code, semantic_recovery_attempt, status, pause_reason`,
    [
      input.userId.toString(), input.sessionId, input.rootClientMessageId,
      input.currentAttempt, input.terminalOutcome,
    ],
  )
  return mapRecoveryJobTerminalRows(result.rows as Array<{
    root_client_message_id: string
    error_code: string | null
    semantic_recovery_attempt: number | string
    status: string
    pause_reason: string | null
  }>)
}
