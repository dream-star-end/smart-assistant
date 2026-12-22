import { query, tx, type QueryRunner } from "../../db/queries.js";
import { getRuntimeChannel } from "../../runtimeChannel.js";
import type { Job, Spec, Status } from "./contract.js";
import { pendingCapacity as MAX_GLOBAL, ownerCapacity as MAX_PER_USER, noticeAttempts as MAX_NOTICES } from "./limits.js";
import { UUID } from "./validate.js";

// These locks cover short DB transactions only. No filesystem, Docker or
// callback traffic while held. The physical worker is reserved by status,
// whereas a lease fences just one observation/update of that worker.
const LOCK = 0x53434a42; // SCJB

interface Row {
  id: string;
  user_id: string;
  session_key: string | null;
  parent_id: string | null;
  status: Status;
  spec: Spec;
  created_at: Date;
  started_at: Date | null;
  finished_at: Date | null;
  progress: number;
  cancel_requested: boolean;
  error: string | null;
  result_csv: string | null;
  position?: number;
}

function mapJob(r: Row): Job {
  return {
    id: r.id, userId: Number(r.user_id), sessionKey: r.session_key, parentId: r.parent_id,
    spec: r.spec, status: r.status, createdAt: r.created_at.toISOString(),
    startedAt: r.started_at?.toISOString() ?? null, finishedAt: r.finished_at?.toISOString() ?? null,
    progress: r.progress, cancelRequested: r.cancel_requested, error: r.error,
    resultCsv: r.result_csv, position: r.position ?? null,
  };
}

const CORE = `j.id, j.user_id, j.session_key, j.parent_id, j.status, j.created_at,
  j.started_at, j.finished_at, j.progress, j.cancel_requested, j.error`;
const DETAIL = `${CORE}, j.spec, j.result_csv`;

// Serve one head per user before their next request. Priority is the later
// of the first waiting time and last service: no permanent newcomer advantage.
// The same rank powers the UI and claim; the active slot counts as one ahead.
const RANK = `WITH pending AS (
  SELECT id, user_id,
    row_number() OVER (PARTITION BY user_id ORDER BY created_at, id) AS turn,
    min(created_at) OVER (PARTITION BY user_id) AS waiting_since
  FROM science_compute_jobs WHERE runtime_channel = $1 AND status = 'queued'
), ranked AS (
  SELECT p.id, (row_number() OVER (
      ORDER BY p.turn, greatest(p.waiting_since, served.last_at), p.user_id
    ) + (SELECT count(*) FROM science_compute_jobs WHERE status = 'running'))::int AS position
  FROM pending p
  LEFT JOIN LATERAL (
    SELECT coalesce(finished_at, statement_timestamp()) AS last_at
    FROM science_compute_jobs
    WHERE runtime_channel = $1 AND user_id = p.user_id AND admitted_at IS NOT NULL
    ORDER BY admitted_at DESC LIMIT 1
  ) served ON true
)`;

async function detail(channel: string, userId: number, id: string, db?: QueryRunner): Promise<Job | null> {
  if (!UUID.test(id)) return null;
  const res = await query<Row>(
    `${RANK} SELECT ${DETAIL}, r.position FROM science_compute_jobs j
       LEFT JOIN ranked r ON r.id = j.id
       WHERE j.runtime_channel = $1 AND j.user_id = $2 AND j.id = $3`, [channel, userId, id], db);
  return res.rows[0] ? mapJob(res.rows[0]) : null;
}

export async function get(userId: number, id: string): Promise<Job | null> {
  return detail(getRuntimeChannel(), userId, id);
}

export async function recent(userId: number): Promise<Job[]> {
  const res = await query<Row>(
    `${RANK} SELECT ${CORE}, r.position, NULL::text AS result_csv,
       jsonb_build_object('title', j.spec->'title', 'engine', j.spec->'engine',
                          'script', '', 'params', j.spec->'params') AS spec
     FROM science_compute_jobs j LEFT JOIN ranked r ON r.id = j.id
     WHERE j.runtime_channel = $1 AND j.user_id = $2
     ORDER BY j.created_at DESC, j.id DESC LIMIT 12`, [getRuntimeChannel(), userId]);
  return res.rows.map(mapJob);
}

export async function enqueue(userId: number, requestId: string, spec: Spec,
  sessionKey: string | null, parentId: string | null): Promise<Job> {
  if (parentId !== null && !UUID.test(parentId)) throw new Error("parent");
  if (UUID.test(requestId)) requestId = requestId.toLowerCase();
  const channel = getRuntimeChannel();
  return tx(async client => {
    await client.query("SELECT pg_advisory_xact_lock($1, 1)", [LOCK]);
    const prior = await client.query<{ id: string; same: boolean }>(
      `SELECT id, (spec = $4::jsonb AND session_key IS NOT DISTINCT FROM $5
        AND parent_id IS NOT DISTINCT FROM $6::uuid) AS same
       FROM science_compute_jobs
       WHERE runtime_channel = $1 AND user_id = $2 AND request_id = $3 FOR UPDATE`,
      [channel, userId, requestId, spec, sessionKey, parentId]);
    let id = prior.rows[0]?.id;
    if (id) {
      if (!prior.rows[0].same) throw new Error("conflict");
    } else {
      if (parentId !== null && !(await client.query(
        `SELECT 1 FROM science_compute_jobs
         WHERE runtime_channel = $1 AND user_id = $2 AND id = $3 FOR KEY SHARE`,
        [channel, userId, parentId])).rowCount) throw new Error("parent");
      const limits = await client.query<{ full: boolean }>(
        `SELECT count(*) >= $2 OR count(*) FILTER (WHERE user_id = $1) >= $3 AS full
         FROM science_compute_jobs WHERE status IN ('queued','running')`,
        [userId, MAX_GLOBAL, MAX_PER_USER]);
      if (limits.rows[0].full) throw new Error("busy");
      const inserted = await client.query<{ id: string }>(
        `INSERT INTO science_compute_jobs (runtime_channel,user_id,request_id,spec,session_key,parent_id)
         VALUES ($1,$2,$3,$4,$5,$6) RETURNING id`, [channel, userId, requestId, spec, sessionKey, parentId]);
      id = inserted.rows[0].id;
    }
    const job = await detail(channel, userId, id, client);
    if (!job) throw new Error("missing compute job after enqueue");
    return job;
  });
}

export async function cancel(userId: number, id: string): Promise<Job | null> {
  if (!UUID.test(id)) return null;
  const channel = getRuntimeChannel();
  // A running job retains its slot until the executor confirms it has stopped.
  await query(
    `UPDATE science_compute_jobs SET cancel_requested = true,
       status = CASE WHEN status = 'queued' THEN 'cancelled' ELSE status END,
       finished_at = CASE WHEN status = 'queued' THEN clock_timestamp() ELSE finished_at END
     WHERE runtime_channel = $1 AND user_id = $2 AND id = $3
       AND status IN ('queued','running') AND NOT cancel_requested`, [channel, userId, id]);
  return detail(channel, userId, id);
}

export type Claimed = Job & { launchRequestedAt: string | null };

export async function claim(token: string): Promise<Claimed | null> {
  return tx(async client => {
    // Serialize pickers. Never SKIP a leased running job and consume another.
    await client.query("SELECT pg_advisory_xact_lock($1, 2)", [LOCK]);
    const channel = getRuntimeChannel();
    const next = await query<{ id: string | null }>(
      `${RANK} SELECT coalesce(
         (SELECT id FROM science_compute_jobs WHERE status = 'running'),
         (SELECT id FROM ranked ORDER BY position LIMIT 1)
       ) AS id`, [channel], client);
    const id = next.rows[0]?.id;
    if (!id) return null;
    const res = await client.query<Row & { launch_requested_at: Date | null }>(
      `UPDATE science_compute_jobs j SET status = 'running',
         admitted_at = coalesce(j.admitted_at, clock_timestamp()),
         lease_token = $2, lease_until = clock_timestamp() + interval '60 seconds'
       WHERE j.id = $3 AND j.runtime_channel = $1 AND j.status IN ('queued','running')
         AND (j.lease_until IS NULL OR j.lease_until <= clock_timestamp())
       RETURNING j.id, j.user_id, j.session_key, j.parent_id, j.status, j.created_at, j.started_at,
         j.finished_at, j.progress, j.cancel_requested, j.error, j.spec, j.result_csv, j.launch_requested_at`,
      [channel, token, id]);
    const row = res.rows[0];
    return row ? { ...mapJob(row), launchRequestedAt: row.launch_requested_at?.toISOString() ?? null } : null;
  });
}

// Only the first observer may hand this job to the sandbox. Lease expiry
// permits reconciliation, never another execution (even before started_at).
export async function markLaunching(id: string, token: string): Promise<boolean> {
  const r = await query(
    `UPDATE science_compute_jobs SET launch_requested_at = clock_timestamp()
     WHERE id = $2 AND runtime_channel = $1 AND lease_token = $3
       AND status = 'running' AND NOT cancel_requested AND lease_until > clock_timestamp()
       AND launch_requested_at IS NULL AND started_at IS NULL`,
    [getRuntimeChannel(), id, token]);
  return r.rowCount === 1;
}

export interface ReleasePatch {
  startedAt?: string;
  progress?: number;
  status?: Exclude<Status, "queued" | "running">;
  resultCsv?: string;
  error?: string;
}

export async function release(id: string, token: string, patch: ReleasePatch): Promise<Job | null> {
  // First observed sandbox timestamp wins forever. Expired observations are
  // ignored, even if a new master has not yet acquired the lease.
  const res = await query<Row>(
    `UPDATE science_compute_jobs j SET
       lease_token = NULL, lease_until = NULL,
       started_at = coalesce(started_at, $4::timestamptz),
       progress = CASE WHEN $6 = 'completed' AND NOT cancel_requested THEN 100
                       ELSE greatest(progress, $5::int) END,
       status = CASE WHEN $6 IS NULL THEN status WHEN cancel_requested THEN 'cancelled' ELSE $6 END,
       result_csv = CASE WHEN $6 = 'completed' AND NOT cancel_requested THEN $7 END,
       error = CASE WHEN NOT cancel_requested AND $6 IN ('failed','timed_out') THEN $8 END,
       finished_at = CASE WHEN $6 IS NOT NULL THEN clock_timestamp() END
     WHERE runtime_channel = $1 AND id = $2 AND status = 'running' AND lease_token = $3
       AND lease_until > clock_timestamp()
     RETURNING ${DETAIL}`,
    [getRuntimeChannel(), id, token, patch.startedAt ?? null,
      Math.min(99, Math.max(0, Math.floor(patch.progress ?? 0))),
      patch.status ?? null, patch.resultCsv ?? null, patch.error?.slice(0, 1600).replaceAll("\0", "�") ?? null]);
  return res.rows[0] ? mapJob(res.rows[0]) : null;
}

export async function claimNotice(token: string): Promise<Job | null> {
  // Terminal state itself is the durable outbox. Delivery must use the job
  // id as its idempotency key: a process may die between send and ack.
  const res = await query<Row>(
    `UPDATE science_compute_jobs j SET notice_token = $2,
       notice_attempts = notice_attempts + 1, notice_after = clock_timestamp() + interval '60 seconds'
     WHERE j.id = (
       SELECT id FROM science_compute_jobs
       WHERE runtime_channel = $1 AND finished_at IS NOT NULL AND session_key IS NOT NULL
         AND notified_at IS NULL AND notice_after <= clock_timestamp() AND notice_attempts < $3
       ORDER BY notice_after, id LIMIT 1 FOR UPDATE SKIP LOCKED
     ) RETURNING ${DETAIL}`, [getRuntimeChannel(), token, MAX_NOTICES]);
  return res.rows[0] ? mapJob(res.rows[0]) : null;
}

export async function ackNotice(id: string, token: string, delivered: boolean): Promise<void> {
  await query(
    `UPDATE science_compute_jobs SET notice_token = NULL,
       notified_at = CASE WHEN $4 THEN clock_timestamp() END,
       notice_after = clock_timestamp() + interval '15 seconds' * (2 ^ least(6, notice_attempts - 1))
     WHERE runtime_channel = $1 AND id = $2 AND notice_token = $3
       AND notice_after > clock_timestamp() AND notified_at IS NULL`,
    [getRuntimeChannel(), id, token, delivered]);
}

// Keep a durable cleanup obligation across a crash between terminal commit
// and sandbox removal. A missing sandbox is idempotent success for the runner.
export async function pendingRemoval(): Promise<string[]> {
  const rows = await query<{ id: string }>(
    `SELECT id FROM science_compute_jobs
     WHERE runtime_channel = $1 AND launch_requested_at IS NOT NULL
       AND finished_at IS NOT NULL AND removed_at IS NULL
     ORDER BY finished_at, id LIMIT 8`, [getRuntimeChannel()]);
  return rows.rows.map(r => r.id);
}

export async function confirmRemoved(id: string): Promise<void> {
  await query(
    `UPDATE science_compute_jobs SET removed_at = clock_timestamp()
     WHERE runtime_channel = $1 AND id = $2 AND launch_requested_at IS NOT NULL
       AND finished_at IS NOT NULL AND removed_at IS NULL`, [getRuntimeChannel(), id]);
}

export async function purge(): Promise<void> {
  // Never prune an active execution or a notification still being delivered.
  await query(
    `WITH old AS (
       SELECT id, row_number() OVER (PARTITION BY user_id ORDER BY finished_at DESC, id) AS n
       FROM science_compute_jobs WHERE runtime_channel = $1 AND finished_at IS NOT NULL
     )
     DELETE FROM science_compute_jobs j USING old
     WHERE old.id = j.id AND (old.n > 48 OR j.finished_at < now() - interval '7 days')
       AND (j.launch_requested_at IS NULL OR j.removed_at IS NOT NULL)
       AND (j.session_key IS NULL OR j.notified_at IS NOT NULL OR
            (j.notice_attempts >= $2 AND j.notice_after <= clock_timestamp()))`,
    [getRuntimeChannel(), MAX_NOTICES]);
}
