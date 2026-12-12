/**
 * Fenced job store for lossless tape materialization + billing/waiver handoff.
 * Claim/complete/fail/requeue copy turnRecoveryStore: due = queued OR leased-with
 * expired lease; owner+epoch CAS; FOR UPDATE SKIP LOCKED.
 */
import type { Pool, PoolClient } from "pg";
import { ImmutableTurnTapeConflict, isVerifiedTapeConflict, TAPE_CONFLICT_CODES } from "./turnTapeConflict.js";

export type Queryable = Pick<Pool | PoolClient, "query">;

export const MATERIALIZATION_MAX_ATTEMPTS = 8;
export const SETTLEMENT_HOT_MAX_ATTEMPTS = 30;
export const SETTLEMENT_MAX_ATTEMPTS = SETTLEMENT_HOT_MAX_ATTEMPTS;
export const DEFAULT_LEASE_MS = 120_000;
export const BACKOFF_BASE_MS = 5_000;
export const BACKOFF_MAX_MS = 5 * 60_000;
export const SETTLEMENT_COLD_BACKOFF_MS = 60 * 60_000;
export const AWAITING_MATERIALIZATION = "awaiting_materialization";

export function jobBackoffMs(attempt: number): number {
  if (attempt <= 1) return BACKOFF_BASE_MS;
  const exp = Math.min(attempt - 1, 20);
  return Math.min(BACKOFF_BASE_MS * 2 ** exp, BACKOFF_MAX_MS);
}

export interface MaterializationJob {
  jobId: string;
  sessionId: string;
  userId: string;
  tapeId: string;
  dispatchId: string | null;
  attempt: number;
  leaseOwner: string;
  leaseEpoch: number;
}

export interface SettlementJob {
  jobId: string;
  sessionId: string;
  userId: string;
  tapeId: string;
  dispatchId: string | null;
  kind: "billing" | "waiver";
  payload: Record<string, unknown>;
  billingAnchorId: string | null;
  requestId: string | null;
  attempt: number;
  leaseOwner: string;
  leaseEpoch: number;
  status: string;
}

export async function enqueueMaterializationJob(
  q: Queryable,
  input: { sessionId: string; userId: string; tapeId: string; dispatchId?: string | null },
): Promise<void> {
  await q.query(
    `INSERT INTO turn_tape_materialization_jobs
       (session_id, user_id, tape_id, dispatch_id)
     VALUES ($1,$2,$3,$4::uuid)
     ON CONFLICT (session_id, user_id, tape_id) DO UPDATE SET
       status = CASE
         WHEN turn_tape_materialization_jobs.status IN ('complete','failed','leased')
           THEN turn_tape_materialization_jobs.status
         ELSE 'queued'
       END,
       next_attempt_at = CASE
         WHEN turn_tape_materialization_jobs.status IN ('complete','failed','leased')
           THEN turn_tape_materialization_jobs.next_attempt_at
         ELSE LEAST(turn_tape_materialization_jobs.next_attempt_at, NOW())
       END,
       updated_at = NOW()`,
    [input.sessionId, input.userId, input.tapeId, input.dispatchId ?? null],
  );
}

export async function enqueueSettlementJob(
  q: Queryable,
  input: {
    sessionId: string;
    userId: string;
    tapeId: string;
    dispatchId?: string | null;
    kind: "billing" | "waiver";
    payload: Record<string, unknown>;
    billingAnchorId?: string | null;
    requestId?: string | null;
    settlementHash?: string | null;
    held?: boolean;
    holdReason?: string;
  },
): Promise<void> {
  const status = input.held === false ? "queued" : "held";
  const holdReason = input.holdReason ?? (status === "held" ? AWAITING_MATERIALIZATION : null);
  await q.query(
    `INSERT INTO turn_tape_settlement_jobs
       (session_id, user_id, tape_id, dispatch_id, kind, payload, billing_anchor_id, request_id, status, last_error, settlement_hash)
     VALUES ($1,$2,$3,$4::uuid,$5,$6::jsonb,$7,$8,$9,$10,$11)
     ON CONFLICT (session_id, user_id, tape_id, kind) DO UPDATE SET
       payload = CASE
         WHEN turn_tape_settlement_jobs.status = 'complete'
           THEN turn_tape_settlement_jobs.payload
         WHEN turn_tape_settlement_jobs.settlement_hash IS NOT NULL
           AND EXCLUDED.settlement_hash IS NOT NULL
           AND turn_tape_settlement_jobs.settlement_hash <> EXCLUDED.settlement_hash
           THEN turn_tape_settlement_jobs.payload
         ELSE turn_tape_settlement_jobs.payload
       END,
       billing_anchor_id = COALESCE(turn_tape_settlement_jobs.billing_anchor_id, EXCLUDED.billing_anchor_id),
       request_id = COALESCE(turn_tape_settlement_jobs.request_id, EXCLUDED.request_id),
       settlement_hash = COALESCE(turn_tape_settlement_jobs.settlement_hash, EXCLUDED.settlement_hash),
       status = CASE
         WHEN turn_tape_settlement_jobs.status = 'complete' THEN 'complete'
         WHEN turn_tape_settlement_jobs.status = 'held'
           AND turn_tape_settlement_jobs.last_error IN ('late_tape_after_fence')
           THEN 'held'
         ELSE turn_tape_settlement_jobs.status
       END,
       updated_at = NOW()
     WHERE turn_tape_settlement_jobs.settlement_hash IS NULL
        OR EXCLUDED.settlement_hash IS NULL
        OR turn_tape_settlement_jobs.settlement_hash = EXCLUDED.settlement_hash`,
    [
      input.sessionId,
      input.userId,
      input.tapeId,
      input.dispatchId ?? null,
      input.kind,
      JSON.stringify(input.payload),
      input.billingAnchorId ?? null,
      input.requestId ?? null,
      status,
      holdReason,
      input.settlementHash ?? null,
    ],
  );
}

export async function holdSettlementJobsForTape(
  q: Queryable,
  input: { sessionId: string; userId: string; tapeId: string; reason: string },
): Promise<void> {
  await q.query(
    `UPDATE turn_tape_settlement_jobs
        SET status='held', last_error=$4, updated_at=NOW()
      WHERE session_id=$1 AND user_id=$2 AND tape_id=$3
        AND status IN ('queued','leased','failed')`,
    [input.sessionId, input.userId, input.tapeId, input.reason],
  );
}

export async function releaseSettlementJobsAfterVerify(
  q: Queryable,
  input: { sessionId: string; userId: string; tapeId: string },
): Promise<void> {
  await q.query(
    `UPDATE turn_tape_settlement_jobs
        SET status='queued', last_error=NULL, next_attempt_at=NOW(), updated_at=NOW()
      WHERE session_id=$1 AND user_id=$2 AND tape_id=$3
        AND status='held'
        AND last_error=$4`,
    [input.sessionId, input.userId, input.tapeId, AWAITING_MATERIALIZATION],
  );
}

export async function requeueFailedSettlementJob(
  q: Queryable,
  input: { sessionId: string; userId: string; tapeId: string; kind?: "billing" | "waiver" },
): Promise<number> {
  const result = await q.query(
    `UPDATE turn_tape_settlement_jobs
        SET status='queued', next_attempt_at=NOW(), updated_at=NOW()
      WHERE session_id=$1 AND user_id=$2 AND tape_id=$3
        AND status IN ('failed','held')
        AND last_error IS DISTINCT FROM 'late_tape_after_fence'
        AND ($4::text IS NULL OR kind=$4)`,
    [input.sessionId, input.userId, input.tapeId, input.kind ?? null],
  );
  return result.rowCount ?? 0;
}

export async function claimDueMaterializationJobs(
  pool: Pool,
  input: { ownerId: string; leaseMs?: number; limit?: number },
): Promise<MaterializationJob[]> {
  const limit = Math.max(1, Math.min(4, Math.trunc(input.limit ?? 1)));
  const leaseMs = Math.max(5_000, Math.trunc(input.leaseMs ?? DEFAULT_LEASE_MS));
  const result = await pool.query<{
    job_id: string;
    session_id: string;
    user_id: string;
    tape_id: string;
    dispatch_id: string | null;
    attempt: number;
    lease_epoch: string;
  }>(
    `WITH due AS (
       SELECT job_id
         FROM turn_tape_materialization_jobs
        WHERE status IN ('queued','leased')
          AND next_attempt_at<=NOW()
          AND (status='queued' OR lease_until<NOW())
        ORDER BY created_at
        FOR UPDATE SKIP LOCKED
        LIMIT $3
     )
     UPDATE turn_tape_materialization_jobs j
        SET status='leased', lease_owner=$1, lease_epoch=j.lease_epoch+1,
            lease_until=NOW()+($2::bigint * INTERVAL '1 millisecond'),
            attempt=j.attempt+1, updated_at=NOW()
       FROM due WHERE j.job_id=due.job_id
     RETURNING j.job_id, j.session_id, j.user_id, j.tape_id, j.dispatch_id::text,
               j.attempt, j.lease_epoch::text`,
    [input.ownerId, leaseMs, limit],
  );
  return result.rows.map((row) => ({
    jobId: row.job_id,
    sessionId: row.session_id,
    userId: row.user_id,
    tapeId: row.tape_id,
    dispatchId: row.dispatch_id,
    attempt: row.attempt,
    leaseOwner: input.ownerId,
    leaseEpoch: Number(row.lease_epoch),
  }));
}

export async function claimDueSettlementJobs(
  pool: Pool,
  input: { ownerId: string; leaseMs?: number; limit?: number },
): Promise<SettlementJob[]> {
  const limit = Math.max(1, Math.min(8, Math.trunc(input.limit ?? 4)));
  const leaseMs = Math.max(5_000, Math.trunc(input.leaseMs ?? DEFAULT_LEASE_MS));
  const result = await pool.query<{
    job_id: string;
    session_id: string;
    user_id: string;
    tape_id: string;
    dispatch_id: string | null;
    kind: "billing" | "waiver";
    payload: Record<string, unknown>;
    billing_anchor_id: string | null;
    request_id: string | null;
    attempt: number;
    lease_epoch: string;
    status: string;
  }>(
    `WITH due AS (
       SELECT j.job_id
         FROM turn_tape_settlement_jobs j
         JOIN client_session_turn_tapes t
           ON t.session_id=j.session_id AND t.user_id=j.user_id AND t.tape_id=j.tape_id
        WHERE j.status IN ('queued','leased')
          AND j.next_attempt_at<=NOW()
          AND (j.status='queued' OR j.lease_until<NOW())
          AND (t.settlement_verified_at IS NOT NULL
               OR t.materialization_status='complete'
               OR t.finalized_at IS NOT NULL)
        ORDER BY j.created_at
        FOR UPDATE OF j SKIP LOCKED
        LIMIT $3
     )
     UPDATE turn_tape_settlement_jobs j
        SET status='leased', lease_owner=$1, lease_epoch=j.lease_epoch+1,
            lease_until=NOW()+($2::bigint * INTERVAL '1 millisecond'),
            attempt=j.attempt+1, updated_at=NOW()
       FROM due WHERE j.job_id=due.job_id
     RETURNING j.job_id, j.session_id, j.user_id, j.tape_id, j.dispatch_id::text,
               j.kind, j.payload, j.billing_anchor_id, j.request_id, j.attempt,
               j.lease_epoch::text, j.status`,
    [input.ownerId, leaseMs, limit],
  );
  return result.rows.map((row) => ({
    jobId: row.job_id,
    sessionId: row.session_id,
    userId: row.user_id,
    tapeId: row.tape_id,
    dispatchId: row.dispatch_id,
    kind: row.kind,
    payload: row.payload,
    billingAnchorId: row.billing_anchor_id,
    requestId: row.request_id,
    attempt: row.attempt,
    leaseOwner: input.ownerId,
    leaseEpoch: Number(row.lease_epoch),
    status: row.status,
  }));
}

export async function renewMaterializationLease(
  q: Queryable,
  job: Pick<MaterializationJob, "jobId" | "leaseOwner" | "leaseEpoch">,
  leaseMs = DEFAULT_LEASE_MS,
): Promise<boolean> {
  const result = await q.query(
    `UPDATE turn_tape_materialization_jobs
        SET lease_until=NOW()+($4::bigint * INTERVAL '1 millisecond'), updated_at=NOW()
      WHERE job_id=$1 AND lease_owner=$2 AND lease_epoch=$3 AND status='leased'
        AND lease_until > clock_timestamp()`,
    [job.jobId, job.leaseOwner, job.leaseEpoch, Math.max(5_000, leaseMs)],
  );
  return (result.rowCount ?? 0) === 1;
}

export async function completeMaterializationJob(
  q: Queryable,
  job: Pick<MaterializationJob, "jobId" | "leaseOwner" | "leaseEpoch">,
): Promise<boolean> {
  const result = await q.query(
    `UPDATE turn_tape_materialization_jobs
        SET status='complete', last_error=NULL, updated_at=NOW()
      WHERE job_id=$1 AND lease_owner=$2 AND lease_epoch=$3 AND status='leased'`,
    [job.jobId, job.leaseOwner, job.leaseEpoch],
  );
  return (result.rowCount ?? 0) === 1;
}

export async function failOrRequeueMaterializationJob(
  q: Queryable,
  job: MaterializationJob,
  error: unknown,
  maxAttempts = MATERIALIZATION_MAX_ATTEMPTS,
): Promise<"failed" | "complete" | "requeued" | "lost"> {
  const message = error instanceof ImmutableTurnTapeConflict ? error.code
    : (error instanceof Error ? error.message : String(error)).slice(0, 2000);
  if (job.attempt >= maxAttempts || isVerifiedTapeConflict(error)) {
    // Match the publisher's header → job lock order. One statement is atomic
    // even through Pool.query. Only the fenced winner may mirror an error.
    // Only durable publication can turn an exception into success. A lone
    // 'complete' flag without finalized_at is ambiguous: preserve the flag,
    // fail the job and keep it visible to operators. Never release settlement.
    const result = await q.query<{ status: "failed" | "complete" }>(
      `WITH header AS MATERIALIZED (
         SELECT finalized_at IS NOT NULL AS published
           FROM client_session_turn_tapes
          WHERE session_id=$5 AND user_id=$6 AND tape_id=$7 FOR UPDATE
       ), terminal AS (
         UPDATE turn_tape_materialization_jobs j
            SET status=CASE WHEN h.published THEN 'complete' ELSE 'failed' END,
                last_error=CASE WHEN h.published THEN NULL ELSE $4::text END,
                lease_owner=NULL, lease_until=NULL, updated_at=NOW()
           FROM (SELECT EXISTS (SELECT 1 FROM header WHERE published) AS published) h
          WHERE j.job_id=$1 AND j.lease_owner=$2 AND j.lease_epoch=$3 AND j.status='leased'
            AND j.session_id=$5 AND j.user_id=$6 AND j.tape_id=$7
         RETURNING j.session_id, j.user_id, j.tape_id, j.attempt, j.last_error, j.status
       ), mirrored AS (
         UPDATE client_session_turn_tapes t
            SET materialization_status='failed', materialization_attempts=j.attempt,
                materialization_error=j.last_error
           FROM terminal j
          WHERE j.status='failed' AND t.session_id=j.session_id AND t.user_id=j.user_id
            AND t.tape_id=j.tape_id AND t.finalized_at IS NULL AND t.materialization_status<>'complete'
       )
       SELECT status FROM terminal`,
      [job.jobId, job.leaseOwner, job.leaseEpoch, message, job.sessionId, job.userId, job.tapeId],
    );
    return result.rows[0]?.status ?? "lost";
  }
  const result = await q.query(
    `UPDATE turn_tape_materialization_jobs
        SET status='queued', last_error=$4,
            next_attempt_at=NOW()+($5::bigint * INTERVAL '1 millisecond'),
            lease_owner=NULL, lease_until=NULL, updated_at=NOW()
      WHERE job_id=$1 AND lease_owner=$2 AND lease_epoch=$3 AND status='leased'`,
    [job.jobId, job.leaseOwner, job.leaseEpoch, message, jobBackoffMs(job.attempt)],
  );
  return (result.rowCount ?? 0) === 1 ? "requeued" : "lost";
}

export async function completeSettlementJob(
  q: Queryable,
  job: Pick<SettlementJob, "jobId" | "leaseOwner" | "leaseEpoch">,
): Promise<boolean> {
  const result = await q.query(
    `UPDATE turn_tape_settlement_jobs
        SET status='complete', last_error=NULL, updated_at=NOW()
      WHERE job_id=$1 AND lease_owner=$2 AND lease_epoch=$3 AND status='leased'`,
    [job.jobId, job.leaseOwner, job.leaseEpoch],
  );
  return (result.rowCount ?? 0) === 1;
}

export async function failOrRequeueSettlementJob(
  q: Queryable,
  job: SettlementJob,
  error: string,
  maxAttempts = SETTLEMENT_HOT_MAX_ATTEMPTS,
): Promise<"failed" | "requeued" | "lost"> {
  const failed = job.attempt >= maxAttempts;
  const result = await q.query(
    `UPDATE turn_tape_settlement_jobs
        SET status=CASE WHEN $6 THEN 'failed' ELSE 'queued' END, last_error=$4,
            next_attempt_at=CASE WHEN $6 THEN next_attempt_at
              ELSE NOW()+($5::bigint * INTERVAL '1 millisecond') END,
            lease_owner=NULL, lease_until=NULL, updated_at=NOW()
      WHERE job_id=$1 AND lease_owner=$2 AND lease_epoch=$3 AND status='leased'`,
    [job.jobId, job.leaseOwner, job.leaseEpoch, error.slice(0, 2000), jobBackoffMs(job.attempt), failed],
  );
  if ((result.rowCount ?? 0) !== 1) return "lost";
  return failed ? "failed" : "requeued";
}

export interface TapeJobAlertCandidate {
  job_id: string;
  user_id: string;
  session_id: string;
  tape_id: string;
  attempt: number;
  error_class: "materialization_failed" | "settlement_failed" | "awaiting_materialization" | "late_tape_after_fence"
    | (typeof TAPE_CONFLICT_CODES)[number];
}

/** Read-only: never release held jobs or expose their payload/raw error. */
export async function listTapeJobAlertCandidates(q: Queryable): Promise<TapeJobAlertCandidate[]> {
  const result = await q.query<TapeJobAlertCandidate>(
    `SELECT job_id, user_id, session_id, tape_id, attempt,
            CASE WHEN last_error=ANY($1::text[]) THEN last_error ELSE 'materialization_failed' END AS error_class
       FROM turn_tape_materialization_jobs WHERE status='failed'
     UNION ALL
     SELECT job_id, user_id, session_id, tape_id, attempt,
            CASE WHEN status='failed' THEN 'settlement_failed' ELSE last_error END AS error_class
       FROM turn_tape_settlement_jobs
      WHERE status='failed'
         OR (status='held' AND (
              (last_error='awaiting_materialization' AND created_at<NOW()-INTERVAL '1 hour')
           OR (last_error='late_tape_after_fence' AND created_at<NOW()-INTERVAL '24 hours')
         ))`,
    [TAPE_CONFLICT_CODES],
  );
  // No LIMIT: already-alerted old jobs must not starve later candidates.
  // created_at is stable across idempotent enqueue, unlike updated_at.
  return result.rows;
}

export async function settlementHandoffPresent(
  q: Queryable,
  input: { sessionId: string; userId: string; tapeId: string },
): Promise<boolean> {
  const billing = await q.query<{ n: string }>(
    `SELECT count(*)::text AS n FROM turn_tape_settlement_jobs
      WHERE session_id=$1 AND user_id=$2 AND tape_id=$3 AND kind='billing'`,
    [input.sessionId, input.userId, input.tapeId],
  );
  const waiver = await q.query<{ n: string }>(
    `SELECT count(*)::text AS n FROM turn_tape_settlement_jobs
      WHERE session_id=$1 AND user_id=$2 AND tape_id=$3 AND kind='waiver'`,
    [input.sessionId, input.userId, input.tapeId],
  );
  const engine = await q.query<{ engine_billings: unknown; waive_reason: string | null }>(
    `SELECT engine_billings, waive_reason FROM client_session_turn_tapes
      WHERE session_id=$1 AND user_id=$2 AND tape_id=$3`,
    [input.sessionId, input.userId, input.tapeId],
  );
  const header = engine.rows[0];
  if (!header) return false;
  const billings = Array.isArray(header.engine_billings) ? header.engine_billings : [];
  if (billings.length > 0 && Number(billing.rows[0]?.n ?? "0") === 0) return false;
  if (header.waive_reason && Number(waiver.rows[0]?.n ?? "0") === 0) return false;
  return true;
}
