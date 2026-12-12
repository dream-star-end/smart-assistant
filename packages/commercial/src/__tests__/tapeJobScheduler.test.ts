import assert from "node:assert/strict";
import { describe, test } from "node:test";
import type { Pool } from "pg";
import { startTapeJobScheduler } from "../db/tapeJobScheduler.js";
import { jobBackoffMs, BACKOFF_BASE_MS, BACKOFF_MAX_MS } from "../db/turnTapeJobs.js";

describe("jobBackoffMs", () => {
  test("starts at 5s and caps at 5min", () => {
    assert.equal(jobBackoffMs(1), BACKOFF_BASE_MS);
    assert.equal(jobBackoffMs(20), BACKOFF_MAX_MS);
  });
});

describe("tapeJobScheduler stop waits in-flight tick (rev2 B6)", () => {
  test("stop does not resolve until the current claim finishes", async () => {
    let claims = 0;
    let settlements = 0;
    let tickEntered = false;
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const pool = {
      async query(sql: string) {
        const s = sql.replace(/\s+/g, " ");
        if (s.includes("turn_tape_settlement_jobs") && s.includes("SKIP LOCKED")) settlements++;
        if (s.includes("FROM turn_tape_materialization_jobs") && s.includes("FOR UPDATE SKIP LOCKED")) {
          claims += 1;
          tickEntered = true;
          await gate;
          return { rows: [] };
        }
        return { rows: [] };
      },
    };
    const handle = startTapeJobScheduler({
      pool: pool as unknown as Pool,
      intervalMs: 60_000,
      runOnStart: true,
    });
    const started = Date.now();
    while (!tickEntered && Date.now() - started < 2_000) {
      await new Promise((r) => setTimeout(r, 5));
    }
    assert.equal(tickEntered, true, "runOnStart should claim immediately");
    const backlog = Array.from({ length: 100 }, () => handle.runNow());
    let stopped = false;
    const stopP = handle.stop().then(() => {
      stopped = true;
    });
    await new Promise((r) => setTimeout(r, 30));
    assert.equal(stopped, false, "stop must wait for in-flight tick");
    release();
    await Promise.all([stopP, ...backlog]);
    await handle.runNow();
    assert.equal(stopped, true);
    assert.equal(claims, 1, "manual ticks must not queue or restart a stopped worker");
    assert.equal(settlements, 0, "draining must not acquire another batch");
  });
});

// OCV5-663: use the real scheduler/store functions with a stateful DB boundary.
function alertFixture() {
  let clock = Date.parse("2026-10-30T12:00:00Z");
  let jobs: "materialization" | "settlement" | null = null;
  let failed = false;
  let failAlerts = false;
  const events: import("../admin/alertOutbox.js").AlertEventInput[] = [];
  const errors: unknown[] = [];
  const completed: string[] = [];
  let scans = 0;
  const row = {
    job_id: "10000000-0000-0000-0000-000000000001", session_id: "session-1", user_id: "c:1",
    tape_id: "a".repeat(64), dispatch_id: null, attempt: 8, lease_epoch: "1",
    kind: "billing", payload: { secret: "PRIVATE PAYLOAD" }, billing_anchor_id: null,
    request_id: null, status: "leased",
  };
  let errorClass = "materialization_failed";
  const pool = {
    async query(sql: string, values?: unknown[]) {
      if (sql.includes("AS error_class")) {
        scans++;
        return { rows: failed ? [{
          job_id: row.job_id, session_id: row.session_id, tape_id: row.tape_id,
          attempt: row.attempt, error_class: errorClass,
        }] : [] };
      }
      if (sql.includes("WITH due")) {
        const kind = sql.includes("FROM turn_tape_materialization_jobs") ? "materialization" : "settlement";
        if (jobs !== kind) return { rows: [] };
        jobs = null;
        row.attempt = kind === "materialization" ? 8 : 30;
        errorClass = `${kind}_failed`;
        return { rows: [row] };
      }
      if (sql.includes("SELECT status FROM terminal")) {
        failed = true;
        return { rowCount: 1, rows: [{ status: "failed" }] };
      }
      if (sql.includes("SET status=CASE") && values?.[5] === true) failed = true;
      if (sql.includes("SET status='complete'")) completed.push(String(values?.[0]));
      return { rowCount: 1, rows: [] };
    },
  };
  const deps = {
    pool: pool as unknown as Pool,
    intervalMs: 60_000,
    onError: (err: unknown) => { errors.push(err); },
    _deps: {
      now: () => clock,
      enqueueAlert: (async (event) => {
        if (failAlerts) throw new Error("alert unavailable");
        events.push(event);
        return { enqueued: 1, suppressed: 0, deduped: 0, skipped_no_channels: false, silenceReason: null, inbox_fallback: false, inbox_mirror: false };
      }) as typeof import("../admin/alertOutbox.js").enqueueAlert,
    },
  };
  return {
    deps, events, errors, completed,
    failNext: (kind: "materialization" | "settlement") => { jobs = kind; },
    advance: (ms: number) => { clock += ms; },
    historicalFailure: () => { failed = true; },
    setErrorClass: (value: string) => { errorClass = value; },
    setAlertFailure: (value: boolean) => { failAlerts = value; },
    scans: () => scans,
  };
}

describe("tape job alerts (OCV5-663)", () => {
  for (const kind of ["materialization", "settlement"] as const) {
    for (const hook of ["missing", "throwing"] as const) {
      test(`${kind} ${hook} hook alerts on first terminal failure even inside scan cooldown`, async () => {
        const f = alertFixture();
        const fail = async () => { throw new Error("SECRET raw failure"); };
        const h = startTapeJobScheduler({ ...f.deps, ...(hook === "throwing" ? {
          materializeTape: fail, settleJob: fail,
        } : {}) });
        try {
          await h.runNow();
          assert.equal(f.scans(), 1);
          f.failNext(kind);
          await h.runNow();
          assert.equal(f.scans(), 2, "terminal transition bypasses scan cooldown");
          assert.equal(f.events.length, 1);
          assert.equal(f.events[0]!.event_type, "ops.tape_job_stuck");
          assert.equal(f.events[0]!.dedupe_key, "ops.tape_job_stuck:summary:2026-10-30");
          assert.equal(f.events[0]!.dedupe_all_statuses, true);
          assert.equal(f.events[0]!.title, "turn_tape 需要检查（1 条回合记录，1 个作业）");
          assert.equal(
            f.events[0]!.body,
            `异常分布: ${kind}_failed=1\nsession=session-1 tape=aaaaaaaaaaaa attempt=${kind === "materialization" ? 8 : 30} error_class=${kind}_failed`,
          );
          assert.equal(JSON.stringify(f.events).includes("SECRET"), false);
          assert.equal(JSON.stringify(f.events).includes("PRIVATE"), false);
          assert.deepEqual(f.events[0]!.payload, {
            count: 1,
            affected_tapes: 1,
            by_error_class: { [`${kind}_failed`]: 1 },
            sample_job_ids: ["10000000-0000-0000-0000-000000000001"],
          });
        } finally { await h.stop(); }
      });
    }
  }

  test("daily keys survive scans, reason changes and restart, and roll at UTC midnight", async () => {
    const f = alertFixture();
    f.historicalFailure();
    const h = startTapeJobScheduler(f.deps);
    try {
      await h.runNow();
      await h.runNow();
      assert.equal(f.events.length, 1, "regular scans are throttled");
      f.advance(60_000);
      f.setErrorClass("awaiting_materialization");
      await h.runNow();
      assert.equal(f.events.length, 2);
      assert.equal(f.events[0]!.dedupe_key, f.events[1]!.dedupe_key);
      assert.equal(f.events[0]!.dedupe_key, "ops.tape_job_stuck:summary:2026-10-30");
      const restarted = startTapeJobScheduler(f.deps);
      try { await restarted.runNow(); } finally { await restarted.stop(); }
      assert.equal(f.events[2]!.dedupe_key, f.events[0]!.dedupe_key);
      f.advance(24 * 60 * 60_000);
      await h.runNow();
      assert.equal(f.events[3]!.dedupe_key, "ops.tape_job_stuck:summary:2026-10-31");
    } finally { await h.stop(); }
  });

  test("aggregates multiple stuck jobs into one daily summary alert with truncation", async () => {
    const clock = Date.parse("2026-10-30T08:00:00Z");
    const events: import("../admin/alertOutbox.js").AlertEventInput[] = [];
    const candidates = Array.from({ length: 12 }, (_, idx) => ({
      job_id: `job-${idx + 1}`,
      user_id: "c:1",
      session_id: `sess-${idx + 1}`,
      tape_id: `${String(idx + 1).padStart(2, "0")}${"b".repeat(62)}`,
      attempt: idx + 1,
      error_class: idx < 7 ? "materialization_failed" : "settlement_failed",
    }));
    // Same tape, separate handoff. A different user's identical key must stay separate.
    candidates[10] = { ...candidates[0]!, job_id: "job-11", error_class: "settlement_failed" };
    candidates[11] = { ...candidates[10]!, job_id: "job-12", user_id: "c:2" };
    const pool = {
      async query(sql: string) {
        if (sql.includes("AS error_class")) return { rows: candidates };
        return { rows: [] };
      },
    };
    const h = startTapeJobScheduler({
      pool: pool as unknown as Pool,
      intervalMs: 60_000,
      _deps: {
        now: () => clock,
        enqueueAlert: (async (event) => {
          events.push(event);
          return {
            enqueued: 1,
            suppressed: 0,
            deduped: 0,
            skipped_no_channels: false,
            silenceReason: null,
            inbox_fallback: false,
            inbox_mirror: false,
          };
        }) as typeof import("../admin/alertOutbox.js").enqueueAlert,
      },
    });
    try {
      await h.runNow();
      assert.equal(events.length, 1, "multiple stuck jobs must produce one summary alert");
      const ev = events[0]!;
      assert.equal(ev.event_type, "ops.tape_job_stuck");
      assert.equal(ev.severity, "warning");
      assert.equal(ev.dedupe_key, "ops.tape_job_stuck:summary:2026-10-30");
      assert.equal(ev.dedupe_all_statuses, true);
      assert.equal(ev.title, "turn_tape 需要检查（11 条回合记录，12 个作业）");
      const lines = ev.body.split("\n");
      assert.equal(lines[0], "异常分布: materialization_failed=7, settlement_failed=5");
      assert.equal(lines.length, 12, "1 header + 10 sample lines + 1 omission line");
      assert.equal(lines[1], "session=sess-1 tape=01bbbbbbbbbb attempt=1 error_class=materialization_failed");
      assert.equal(lines[10], "session=sess-10 tape=10bbbbbbbbbb attempt=10 error_class=settlement_failed");
      assert.equal(lines[11], "(另略 2 条)");
      assert.deepEqual(ev.payload, {
        count: 12,
        affected_tapes: 11,
        by_error_class: { materialization_failed: 7, settlement_failed: 5 },
        sample_job_ids: candidates.slice(0, 10).map((c) => c.job_id),
      });
    } finally {
      await h.stop();
    }
  });

  test("alert errors do not block normal settlement or disable future scans", async () => {
    const f = alertFixture();
    f.historicalFailure();
    f.failNext("settlement");
    f.setAlertFailure(true);
    const h = startTapeJobScheduler({ ...f.deps, settleJob: async () => {} });
    try {
      await h.runNow();
      assert.equal(f.completed.length, 1);
      assert.equal(f.errors.length, 1);
      f.setAlertFailure(false);
      f.advance(60_000);
      await h.runNow();
      assert.equal(f.events.length, 1);
    } finally { await h.stop(); }
  });
});
