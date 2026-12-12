import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { after, before, beforeEach, describe, test } from "node:test";
import { Pool } from "pg";
import { readTurnDiagnostics } from "../admin/turnDiagnostics.js";
import { readTapeConsistency } from "../admin/businessHealth.js";
import { startTapeJobScheduler } from "../db/tapeJobScheduler.js";
import { verifyCanonicalSettlementAuthority } from "../db/sessions/pgTurnTapeFinalizeVerify.js";
import { materializeLosslessTurn } from "../http/losslessTurnTape.js";
import {
  claimDueMaterializationJobs,
  claimDueSettlementJobs,
  failOrRequeueMaterializationJob,
  failOrRequeueSettlementJob,
  listTapeJobAlertCandidates,
  enqueueSettlementJob,
  releaseSettlementJobsAfterVerify,
  enqueueMaterializationJob,
  renewMaterializationLease,
} from "../db/turnTapeJobs.js";

const TEST_DB_URL =
  process.env.TEST_DATABASE_URL ?? "postgres://test:test@127.0.0.1:55432/openclaude_test";
const REQUIRE_TEST_DB = process.env.CI === "true" || process.env.REQUIRE_TEST_DB === "1";
const SCHEMA = "oc_tape_mat_self_evict_test";

let pool: Pool;
let pgAvailable = false;

async function probeAvailability(): Promise<boolean> {
  const p = new Pool({ connectionString: TEST_DB_URL, max: 1, connectionTimeoutMillis: 1500 });
  try {
    await p.query("SELECT 1");
    await p.end();
    return true;
  } catch {
    try {
      await p.end();
    } catch {
      /* ignore */
    }
    return false;
  }
}

const maybe = (name: string, fn: () => Promise<void> | void) =>
  test(name, async (t) => {
    if (!pgAvailable) {
      t.skip("PG 不可用");
      return;
    }
    await fn();
  });

before(async () => {
  assert.match(new URL(TEST_DB_URL).pathname, /_test$/, "test database required");
  pgAvailable = await probeAvailability();
  if (!pgAvailable) {
    if (REQUIRE_TEST_DB) throw new Error("REQUIRE_TEST_DB=1 但 PG 不可用");
    return;
  }
  const admin = new Pool({ connectionString: TEST_DB_URL, max: 1 });
  await admin.query("CREATE EXTENSION IF NOT EXISTS pgcrypto WITH SCHEMA public");
  await admin.query(`DROP SCHEMA IF EXISTS ${SCHEMA} CASCADE`);
  await admin.query(`CREATE SCHEMA ${SCHEMA}`);
  await admin.end();
  pool = new Pool({
    connectionString: TEST_DB_URL,
    max: 4,
    options: `-c search_path=${SCHEMA}`,
  });
  await pool.query(`
    CREATE TABLE client_session_turn_tapes (
      session_id text NOT NULL, user_id text NOT NULL, tape_id text NOT NULL,
      materialization_status text NOT NULL DEFAULT 'pending',
      materialization_attempts integer NOT NULL DEFAULT 0,
      materialization_error text,
      settlement_verified_at timestamptz, finalized_at bigint,
      PRIMARY KEY (session_id, user_id, tape_id)
    )
  `);
  const migration = readFileSync(new URL("../db/migrations/0228_turn_visible_finalize.sql", import.meta.url), "utf8");
  await pool.query(migration.slice(
    migration.indexOf("CREATE TABLE IF NOT EXISTS turn_tape_materialization_jobs"),
    migration.indexOf("-- Blocker 2:"),
  ));
  await pool.query(`ALTER TABLE turn_tape_settlement_jobs
    ADD COLUMN settlement_hash text, ADD COLUMN cold_attempts integer NOT NULL DEFAULT 0`);
});

after(async () => {
  if (!pgAvailable) return;
  const admin = new Pool({ connectionString: TEST_DB_URL, max: 1 });
  await admin.query(`DROP SCHEMA IF EXISTS ${SCHEMA} CASCADE`);
  await admin.end();
  await pool.end();
});

beforeEach(async () => {
  if (pgAvailable) await pool.query("TRUNCATE turn_tape_materialization_jobs, turn_tape_settlement_jobs, client_session_turn_tapes");
});

async function jobRow(sessionId: string, tapeId: string) {
  const row = (
    await pool.query<{
      job_id: string;
      status: string;
      lease_owner: string | null;
      lease_epoch: string;
      next_attempt_at: Date;
      lease_until: Date | null;
    }>(
      `SELECT job_id, status, lease_owner, lease_epoch::text, next_attempt_at, lease_until
         FROM turn_tape_materialization_jobs
        WHERE session_id=$1 AND tape_id=$2`,
      [sessionId, tapeId],
    )
  ).rows[0];
  assert.ok(row);
  return row;
}

describe("turn tape materialization job lease fencing", () => {
  maybe("claim then re-enqueue must not evict the live lease; renew CAS still succeeds", async () => {
    const sessionId = "s-self-evict";
    const userId = "c:1";
    const tapeId = "a".repeat(64);
    await enqueueMaterializationJob(pool, { sessionId, userId, tapeId });
    const claimed = await claimDueMaterializationJobs(pool, {
      ownerId: "worker-a",
      leaseMs: 60_000,
    });
    assert.equal(claimed.length, 1);
    const job = claimed[0]!;
    const before = await jobRow(sessionId, tapeId);
    assert.equal(before.status, "leased");

    await enqueueMaterializationJob(pool, { sessionId, userId, tapeId });
    const after = await jobRow(sessionId, tapeId);
    assert.equal(after.status, "leased", "re-enqueue must not stomp in-flight leased → queued");
    assert.equal(after.lease_owner, "worker-a");
    assert.equal(after.lease_epoch, before.lease_epoch);
    assert.equal(after.next_attempt_at.getTime(), before.next_attempt_at.getTime());

    const stolen = await claimDueMaterializationJobs(pool, {
      ownerId: "worker-b",
      leaseMs: 60_000,
    });
    assert.equal(stolen.length, 0, "a live leased row must not be stealable after re-enqueue");

    const held = await renewMaterializationLease(pool, job);
    assert.equal(held, true, "renew CAS requires status='leased'; this failed before the fix");
  });

  maybe("expired leased row is still claimable after a worker crash", async () => {
    const sessionId = "s-crash-recover";
    const userId = "c:1";
    const tapeId = "b".repeat(64);
    await enqueueMaterializationJob(pool, { sessionId, userId, tapeId });
    const claimed = await claimDueMaterializationJobs(pool, {
      ownerId: "worker-dead",
      leaseMs: 60_000,
    });
    assert.equal(claimed.length, 1);
    const job = claimed[0]!;
    await enqueueMaterializationJob(pool, { sessionId, userId, tapeId });
    await pool.query(
      `UPDATE turn_tape_materialization_jobs
          SET lease_until = NOW() - INTERVAL '1 second'
        WHERE job_id=$1`,
      [job.jobId],
    );
    const recovered = await claimDueMaterializationJobs(pool, {
      ownerId: "worker-alive",
      leaseMs: 60_000,
    });
    assert.equal(recovered.length, 1);
    assert.equal(recovered[0]!.jobId, job.jobId);
    assert.equal(recovered[0]!.leaseOwner, "worker-alive");
    assert.ok(recovered[0]!.leaseEpoch > job.leaseEpoch);
  });

  maybe("complete and failed rows stay terminal on re-enqueue", async () => {
    for (const status of ["complete", "failed"] as const) {
      const sessionId = `s-keep-${status}`;
      const tapeId = status === "complete" ? "c".repeat(64) : "d".repeat(64);
      await enqueueMaterializationJob(pool, { sessionId, userId: "c:1", tapeId });
      await pool.query(
        `UPDATE turn_tape_materialization_jobs
            SET status=$3, next_attempt_at=NOW() + INTERVAL '1 hour'
          WHERE session_id=$1 AND tape_id=$2`,
        [sessionId, tapeId, status],
      );
      const before = await jobRow(sessionId, tapeId);
      await enqueueMaterializationJob(pool, { sessionId, userId: "c:1", tapeId });
      const after = await jobRow(sessionId, tapeId);
      assert.equal(after.status, status);
      assert.equal(after.next_attempt_at.getTime(), before.next_attempt_at.getTime());
    }
  });
});


describe("materialization failure consistency (OCV5-1212)", () => {
  const key = { sessionId: "s-conflict", userId: "c:1", tapeId: "e".repeat(64) };

  async function prepare() {
    await pool.query(
      "INSERT INTO client_session_turn_tapes(session_id,user_id,tape_id) VALUES ($1,$2,$3)",
      [key.sessionId, key.userId, key.tapeId],
    );
    await enqueueMaterializationJob(pool, key);
    await enqueueSettlementJob(pool, { ...key, kind: "billing", payload: {} });
  }

  maybe("real authority mismatch is quarantined on attempt one, settlement remains held", async () => {
    await prepare();
    const turn = materializeLosslessTurn({
      sessionId: key.sessionId, agentId: "main", turnIndex: 1,
      turnKey: "c".repeat(64), createdAt: 1787486000000,
      text: "finished", status: "completed",
    }, { runtimeBatching: true });
    const errors: unknown[] = [];
    const handle = startTapeJobScheduler({
      pool, intervalMs: 60_000,
      materializeTape: async () => {
        // Only the persisted Phase A billing list differs from the verified payload.
        verifyCanonicalSettlementAuthority({
          engine_billings: [{ requestId: "a".repeat(32) }],
          record_storage_format: 3, settlement_hash: null,
        } as Parameters<typeof verifyCanonicalSettlementAuthority>[0],
        {} as Parameters<typeof verifyCanonicalSettlementAuthority>[1], turn);
      },
      onError: (error) => { errors.push(error); },
      _deps: { enqueueAlert: async () => ({
        enqueued: 1, suppressed: 0, deduped: 0, skipped_no_channels: false,
        silenceReason: null, inbox_fallback: false, inbox_mirror: false,
      }) },
    });
    try {
      await handle.runNow();
      assert.match(String(errors[0]), /engineBillings mismatch/);
      assert.deepEqual((await listTapeJobAlertCandidates(pool)).map(j => j.error_class),
        ["TAPE_ENGINE_BILLINGS_MISMATCH"]);
      const state = await pool.query(
        `SELECT m.status, m.attempt, t.materialization_status, t.materialization_attempts,
                s.status AS settlement, t.finalized_at, t.settlement_verified_at
           FROM client_session_turn_tapes t
           JOIN turn_tape_materialization_jobs m USING (session_id,user_id,tape_id)
           JOIN turn_tape_settlement_jobs s USING (session_id,user_id,tape_id)`,
      );
      assert.deepEqual(state.rows, [{
        status: "failed", attempt: 1, materialization_status: "failed",
        materialization_attempts: 1, settlement: "held", finalized_at: null, settlement_verified_at: null,
      }]);
      await enqueueMaterializationJob(pool, key);
      assert.deepEqual(await claimDueMaterializationJobs(pool, { ownerId: "worker-b" }), []);
      assert.deepEqual(await claimDueSettlementJobs(pool, { ownerId: "worker-b" }), []);
    } finally { await handle.stop(); }
  });

  maybe("health separates contradictory terminal states from held handoffs without double-counting", async () => {
    await prepare();
    await enqueueSettlementJob(pool, { ...key, kind: "waiver", payload: {} });
    await pool.query("UPDATE turn_tape_materialization_jobs SET status='failed'");
    await pool.query("UPDATE client_session_turn_tapes SET materialization_status='failed'");
    await pool.query(`INSERT INTO client_session_turn_tapes
      (session_id,user_id,tape_id,materialization_status,finalized_at)
      VALUES ('another','c:1','a','failed',NULL), ('ok','c:1','a','complete',1)`);
    await pool.query(`INSERT INTO turn_tape_materialization_jobs
      (session_id,user_id,tape_id,status)
      VALUES ('another','c:1','a','complete'), ('ok','c:1','a','complete')`);
    const result = await readTapeConsistency(pool, 5_000);
    assert.equal(result.tapeTerminalMismatch.count, 1);
    assert.equal(result.materializationBlockingSettlement.count, 1);
    assert.equal((await pool.query("SELECT count(*)::int AS n FROM turn_tape_settlement_jobs WHERE status='held'")).rows[0].n, 2);
  });

  maybe("a rejected header write rolls back the terminal job transition", async () => {
    await prepare();
    const [job] = await claimDueMaterializationJobs(pool, { ownerId: "worker" });
    await pool.query(`ALTER TABLE client_session_turn_tapes ADD CONSTRAINT injected_failure
      CHECK (materialization_status <> 'failed')`);
    try {
      await assert.rejects(failOrRequeueMaterializationJob(pool, job!, "fault", 1),
        (error: { code?: string }) => error.code === "23514");
      assert.equal((await jobRow(key.sessionId, key.tapeId)).status, "leased");
      assert.equal(await renewMaterializationLease(pool, job!), true);
    } finally {
      await pool.query("ALTER TABLE client_session_turn_tapes DROP CONSTRAINT injected_failure");
    }
  });

  maybe("a late failure cannot downgrade a published header", async () => {
    await prepare();
    const [job] = await claimDueMaterializationJobs(pool, { ownerId: "worker" });
    await pool.query("UPDATE client_session_turn_tapes SET materialization_status='complete', finalized_at=1");
    assert.equal(await failOrRequeueMaterializationJob(pool, job!, "late failure", 1), "complete");
    assert.equal((await pool.query("SELECT materialization_status FROM client_session_turn_tapes")).rows[0].materialization_status, "complete");
    assert.equal((await jobRow(key.sessionId, key.tapeId)).status, "complete");
    assert.equal((await pool.query("SELECT status FROM turn_tape_settlement_jobs")).rows[0].status, "held");
  });

  maybe("an ambiguous header is neither silently cleared nor overwritten on failure", async () => {
    await prepare();
    const [job] = await claimDueMaterializationJobs(pool, { ownerId: "worker" });
    await pool.query("UPDATE client_session_turn_tapes SET materialization_status='complete'");
    assert.equal(await failOrRequeueMaterializationJob(pool, job!, "hook missing", 1), "failed");
    assert.equal((await pool.query("SELECT materialization_status FROM client_session_turn_tapes")).rows[0].materialization_status, "complete");
    assert.equal((await jobRow(key.sessionId, key.tapeId)).status, "failed");
  });

  maybe("a stale worker cannot poison a newer lease and a transient lookalike retries", async () => {
    await prepare();
    const [old] = await claimDueMaterializationJobs(pool, { ownerId: "worker" });
    await pool.query("UPDATE turn_tape_materialization_jobs SET lease_until=NOW()-INTERVAL '1 second'");
    const [current] = await claimDueMaterializationJobs(pool, { ownerId: "worker" });
    assert.ok(current!.leaseEpoch > old!.leaseEpoch);
    assert.equal(await failOrRequeueMaterializationJob(pool, old!, { immutableConflict: true }), "lost");
    assert.equal((await jobRow(key.sessionId, key.tapeId)).status, "leased");
    const transient = Object.assign(new Error("lossless turn tape engineBillings mismatch"), { retryable: true });
    assert.equal(await failOrRequeueMaterializationJob(pool, current!, transient), "requeued");
    assert.equal((await jobRow(key.sessionId, key.tapeId)).status, "queued");
    assert.equal((await pool.query("SELECT materialization_status FROM client_session_turn_tapes")).rows[0].materialization_status, "pending");
  });
});

describe("turn tape terminal retry bounds (OCV5-663)", () => {
  maybe("materialization stops at eight attempts and old failed jobs are never reclaimed", async () => {
    await pool.query(`INSERT INTO client_session_turn_tapes(session_id,user_id,tape_id) VALUES ('s-bound','c:1','t')`);
    await pool.query(`INSERT INTO turn_tape_materialization_jobs
      (session_id,user_id,tape_id,attempt,next_attempt_at) VALUES ('s-bound','c:1','t',6,NOW()-INTERVAL '2 hours')`);
    const [retry] = await claimDueMaterializationJobs(pool, { ownerId: "worker" });
    assert.equal(retry!.attempt, 7);
    assert.equal(await failOrRequeueMaterializationJob(pool, retry!, "temporary"), "requeued");
    assert.equal((await jobRow("s-bound", "t")).status, "queued");
    await pool.query(`UPDATE turn_tape_materialization_jobs SET next_attempt_at=NOW()-INTERVAL '2 hours'`);
    const [last] = await claimDueMaterializationJobs(pool, { ownerId: "worker" });
    assert.equal(last!.attempt, 8);
    const before = await jobRow("s-bound", "t");
    assert.equal(await failOrRequeueMaterializationJob(pool, { ...last!, leaseEpoch: 0 }, "stale"), "lost");
    assert.equal(await failOrRequeueMaterializationJob(pool, last!, "invalid parent locator"), "failed");
    const terminal = await jobRow("s-bound", "t");
    assert.equal(terminal.status, "failed");
    assert.equal(terminal.lease_owner, null);
    assert.equal(terminal.lease_until, null);
    assert.equal(terminal.next_attempt_at.getTime(), before.next_attempt_at.getTime());
    assert.equal((await pool.query("SELECT materialization_status FROM client_session_turn_tapes")).rows[0].materialization_status, "failed");
    await pool.query(`INSERT INTO turn_tape_materialization_jobs
      (session_id,user_id,tape_id,status,attempt,next_attempt_at)
      VALUES ('old','c:1','old','failed',1355,NOW()-INTERVAL '1 day')`);
    assert.deepEqual(await claimDueMaterializationJobs(pool, { ownerId: "next-worker" }), []);
  });

  maybe("settlement stops at thirty attempts while preserving verification and lease fencing", async () => {
    await pool.query(`INSERT INTO client_session_turn_tapes(session_id,user_id,tape_id,materialization_status)
      VALUES ('s-settle','c:1','t','complete'), ('unverified','c:1','u','pending')`);
    await pool.query(`INSERT INTO turn_tape_settlement_jobs
      (session_id,user_id,tape_id,kind,status,attempt,next_attempt_at)
      VALUES ('s-settle','c:1','t','billing','queued',28,NOW()-INTERVAL '2 hours'),
             ('unverified','c:1','u','billing','queued',0,NOW()-INTERVAL '2 hours')`);
    const [retry] = await claimDueSettlementJobs(pool, { ownerId: "worker" });
    assert.equal(retry!.attempt, 29);
    assert.equal(await failOrRequeueSettlementJob(pool, retry!, "temporary"), "requeued");
    await pool.query(`UPDATE turn_tape_settlement_jobs SET next_attempt_at=NOW()-INTERVAL '2 hours' WHERE session_id='s-settle'`);
    const [last] = await claimDueSettlementJobs(pool, { ownerId: "worker" });
    assert.equal(last!.attempt, 30);
    const before = (await pool.query("SELECT next_attempt_at FROM turn_tape_settlement_jobs WHERE job_id=$1", [last!.jobId])).rows[0];
    assert.equal(await failOrRequeueSettlementJob(pool, { ...last!, leaseOwner: "stale" }, "stale"), "lost");
    assert.equal(await failOrRequeueSettlementJob(pool, last!, "permanent"), "failed");
    const row = (await pool.query("SELECT * FROM turn_tape_settlement_jobs WHERE job_id=$1", [last!.jobId])).rows[0];
    assert.equal(row.status, "failed");
    assert.equal(row.cold_attempts, 0);
    assert.equal(row.lease_owner, null);
    assert.equal(row.lease_until, null);
    assert.equal(row.next_attempt_at.getTime(), before.next_attempt_at.getTime());
    await enqueueSettlementJob(pool, { sessionId: "s-settle", userId: "c:1", tapeId: "t", kind: "billing", payload: {} });
    assert.deepEqual(await claimDueSettlementJobs(pool, { ownerId: "next-worker" }), []);

    await pool.query(`INSERT INTO turn_tape_settlement_jobs
      (session_id,user_id,tape_id,kind,status,lease_until)
      VALUES ('s-settle','c:1','t','waiver','leased',NOW()-INTERVAL '1 second')`);
    const [recovered] = await claimDueSettlementJobs(pool, { ownerId: "recovery" });
    assert.equal(recovered!.kind, "waiver");
    assert.equal(recovered!.leaseEpoch, 1);
    assert.deepEqual(await claimDueSettlementJobs(pool, { ownerId: "thief" }), []);
  });

  maybe("alert candidates include failed and only held jobs past their reason-specific timeout", async () => {
    // Freeze NOW() in one transaction to prove exact 1h/24h boundaries.
    const client = await pool.connect();
    try {
      await client.query("BEGIN");
      await client.query(`INSERT INTO turn_tape_materialization_jobs
        (session_id,user_id,tape_id,status,attempt,last_error)
        VALUES ('failed-mat','c:1','a','failed',1355,'SECRET payload')`);
      await client.query(`INSERT INTO turn_tape_settlement_jobs
        (session_id,user_id,tape_id,kind,status,last_error,created_at,updated_at)
        VALUES
        ('failed-settle','c:1','a','billing','failed','SECRET payload',NOW(),NOW()),
        ('await-old','c:1','b','billing','held','awaiting_materialization',NOW()-INTERVAL '1 hour 1 second',NOW()),
        ('await-edge','c:1','c','billing','held','awaiting_materialization',NOW()-INTERVAL '1 hour',NOW()),
        ('late-old','c:1','d','billing','held','late_tape_after_fence',NOW()-INTERVAL '24 hours 1 second',NOW()),
        ('late-edge','c:1','e','billing','held','late_tape_after_fence',NOW()-INTERVAL '24 hours',NOW()),
        ('other','c:1','f','billing','held','SECRET unknown',NOW()-INTERVAL '3 days',NOW()),
        ('complete','c:1','g','billing','complete',NULL,NOW()-INTERVAL '3 days',NOW())`);
      const candidates = await listTapeJobAlertCandidates(client);
      assert.deepEqual(candidates.map((j) => j.session_id).sort(), ["await-old", "failed-mat", "failed-settle", "late-old"]);
      assert.equal(JSON.stringify(candidates).includes("SECRET"), false);
      assert.deepEqual(candidates.map((j) => j.error_class).sort(), ["awaiting_materialization", "late_tape_after_fence", "materialization_failed", "settlement_failed"]);
      await releaseSettlementJobsAfterVerify(client, { sessionId: "late-old", userId: "c:1", tapeId: "d" });
      assert.equal((await client.query(`SELECT status FROM turn_tape_settlement_jobs WHERE session_id='late-old'`)).rows[0].status, "held");
    } finally {
      await client.query("ROLLBACK");
      client.release();
    }
  });
});

describe("session-scoped turn diagnostics (OCV5-1214)", () => {
  maybe("first visible event belongs to the owner, missing stays unknown; no content leaves PG", async () => {
    await pool.query(`
      CREATE TABLE turn_dispatches (
        dispatch_id uuid PRIMARY KEY, user_id bigint, session_id text, admitted_at timestamptz,
        accepted_at timestamptz, model text, status text, attempt_no integer, body text
      );
      CREATE TABLE turn_traces (
        dispatch_id uuid, user_id bigint, first_visible_at timestamptz, trace_id text,
        runtime_source_commit text, control_plane_commit text, created_at timestamptz
      );
      INSERT INTO turn_dispatches VALUES
        ('00000000-0000-0000-0000-000000000001',1,'web','2026-01-01T00:00:00Z','2026-01-01T00:00:01Z','chosen','terminal',2,'SECRET'),
        ('00000000-0000-0000-0000-000000000002',2,'web',now(),now(),'other','terminal',1,'SECRET'),
        ('00000000-0000-0000-0000-000000000003',1,'web',now(),NULL,'waiting','admitted',1,'SECRET');
      INSERT INTO turn_traces VALUES
        ('00000000-0000-0000-0000-000000000001',2,'2026-01-01T00:00:01Z','wrong','badbad1',NULL,now()),
        ('00000000-0000-0000-0000-000000000001',1,'2026-01-01T00:00:04Z','later','bbbbbbb',NULL,now()),
        ('00000000-0000-0000-0000-000000000001',1,'2026-01-01T00:00:03Z','first','aaaaaaa','bad!',now());
    `);
    const result = await readTurnDiagnostics(pool, "c:1", "web");
    assert.equal(result.unknown, false);
    assert.equal(result.turns.length, 2);
    const [waiting, done] = result.turns;
    assert.equal(waiting?.firstVisibleMs, null);
    assert.equal(done?.admissionMs, 1000);
    assert.equal(done?.firstVisibleMs, 2000);
    assert.equal(done?.runtime, "aaaaaaa");
    assert.equal(done?.host, null);
    assert.equal(done?.held, null);
    assert.doesNotMatch(JSON.stringify(result), /SECRET|other|badbad1/);
    assert.deepEqual((await readTurnDiagnostics(pool, "c:1", "other")).turns, []);
  });
});
