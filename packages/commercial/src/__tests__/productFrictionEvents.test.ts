import assert from "node:assert/strict";
import { describe, test } from "node:test";

import type { QueryRunner } from "../db/queries.js";
import { normalizeClientFrictionReport } from "../http/clientErrors.js";
import { productFrictionEventKey, recordProductFrictionEvent } from "../productFriction/events.js";

function captureRunner(): { runner: QueryRunner; sql: string; params: unknown[] } {
  const captured = { sql: "", params: [] as unknown[] };
  const runner: QueryRunner = {
    async query(sql, params) {
      captured.sql = sql;
      captured.params = [...(params ?? [])];
      return { rows: [], rowCount: 1, command: "INSERT", oid: 0, fields: [] };
    },
  };
  return { runner, ...captured, get sql() { return captured.sql; }, get params() { return captured.params; } };
}

const base = {
  correlation: "sess:cmid",
  surface: "chat",
  stage: "problem_card",
  code: "upstream_failed",
} as const;

describe("recordProductFrictionEvent 0278 dimensions", () => {
  test("upsert SQL adopts presentation/path/reason only under the same outcome CASE", async () => {
    const cap = captureRunner();
    await recordProductFrictionEvent({
      ...base,
      outcome: "failed",
      path: "decision_timeout",
      reason: "not_recoverable",
      presentation: "red",
    }, cap.runner);
    assert.match(cap.sql, /presentation, path, reason, recovered_at/);
    const adopt =
      /\(product_friction_events\.outcome NOT IN \('recovered','succeeded','abandoned','cancelled'\) AND \(product_friction_events\.outcome='pending' OR \(product_friction_events\.outcome='failed' AND EXCLUDED\.outcome IN \('recovered','succeeded','abandoned','cancelled'\)\)\)\)/;
    assert.match(cap.sql, adopt);
    assert.match(
      cap.sql,
      /path = CASE WHEN \(product_friction_events\.outcome NOT IN/,
    );
    assert.match(
      cap.sql,
      /THEN COALESCE\(EXCLUDED\.path, product_friction_events\.path\) ELSE product_friction_events\.path END/,
    );
    assert.match(
      cap.sql,
      /THEN COALESCE\(EXCLUDED\.presentation, product_friction_events\.presentation\) ELSE product_friction_events\.presentation END/,
    );
    assert.match(
      cap.sql,
      /THEN COALESCE\(EXCLUDED\.reason, product_friction_events\.reason\) ELSE product_friction_events\.reason END/,
    );
    // Outcome CASE itself is unchanged (terminal freeze + pending/failed recovery).
    assert.match(
      cap.sql,
      /WHEN product_friction_events\.outcome IN \('recovered','succeeded','abandoned','cancelled'\)\s+THEN product_friction_events\.outcome/,
    );
  });

  test("pending→failed(path=decision_timeout) binds the new path", async () => {
    const cap = captureRunner();
    await recordProductFrictionEvent({
      ...base,
      outcome: "failed",
      path: "decision_timeout",
    }, cap.runner);
    assert.equal(cap.params[5], "failed");
    assert.equal(cap.params[22], "decision_timeout");
  });

  test("illegal path/reason/presentation are stored as NULL rather than throwing", async () => {
    const cap = captureRunner();
    await recordProductFrictionEvent({
      ...base,
      outcome: "failed",
      path: "Decision-Timeout",
      reason: "has spaces / url",
      presentation: "purple" as never,
    }, cap.runner);
    assert.equal(cap.params[21], null, "illegal presentation → NULL");
    assert.equal(cap.params[22], null, "illegal path → NULL");
    assert.equal(cap.params[23], null, "illegal reason → NULL");
  });

  test("valid presentation/path/reason survive sanitizer", async () => {
    const cap = captureRunner();
    await recordProductFrictionEvent({
      ...base,
      outcome: "pending",
      presentation: "soft",
      path: "deferred",
      reason: "silent_no_progress",
    }, cap.runner);
    assert.equal(cap.params[21], "soft");
    assert.equal(cap.params[22], "deferred");
    assert.equal(cap.params[23], "silent_no_progress");
  });

  test("two tabs reporting turn_error for the same trace_id converge on identical event_key and preserve enriched fields", async () => {
    const calls: Array<{ sql: string; params: unknown[] }> = [];
    const runner: QueryRunner = {
      async query(sql, params) {
        calls.push({ sql, params: [...(params ?? [])] });
        return { rows: [], rowCount: 1, command: "INSERT", oid: 0, fields: [] };
      },
    };

    const tab1 = normalizeClientFrictionReport({
      event_id: "uuid_tab_a",
      surface: "chat",
      stage: "turn_error",
      code: "RUNNER_CRASHED",
      outcome: "failed",
      trace_id: "34c59cb0aabbccdd",
      session_id: "sess_dedup",
      latency_ms: 41_000,
      model: "antigravity-gemini-4-neon-remote",
      provider: "antigravity",
    }, "fb_a");
    const tab2 = normalizeClientFrictionReport({
      event_id: "uuid_tab_b",
      surface: "chat",
      stage: "turn_error",
      code: "RUNNER_CRASHED",
      outcome: "failed",
      trace_id: "34c59cb0aabbccdd",
      session_id: "sess_dedup",
      latency_ms: 95_000,
    }, "fb_b");

    await recordProductFrictionEvent({ ...tab1, userId: 3n }, runner);
    await recordProductFrictionEvent({ ...tab2, userId: 3n }, runner);

    assert.equal(calls.length, 2, "turn_error writes must not trigger extra queries");
    const expectedKey = productFrictionEventKey({
      surface: "chat",
      stage: "turn_error",
      correlation: "34c59cb0aabbccdd",
    });
    assert.equal(calls[0]!.params[0], expectedKey);
    assert.equal(calls[1]!.params[0], expectedKey);
    assert.equal(calls[0]!.params[6], 1);
    assert.equal(calls[1]!.params[6], 1);
    assert.match(calls[0]!.sql, /attempts = GREATEST\(product_friction_events\.attempts, EXCLUDED\.attempts\)/);
    assert.match(
      calls[0]!.sql,
      /ELSE COALESCE\(product_friction_events\.latency_ms, EXCLUDED\.latency_ms\) END/,
    );
  });

  test("recovery_decision with traceId and reason backfills null problem_card reason without extra queries on other paths", async () => {
    const calls: Array<{ sql: string; params: unknown[] }> = [];
    const runner: QueryRunner = {
      async query(sql, params) {
        calls.push({ sql, params: [...(params ?? [])] });
        return { rows: [], rowCount: 1, command: "INSERT", oid: 0, fields: [] };
      },
    };

    await recordProductFrictionEvent({
      correlation: "sess_race:cmid_1",
      userId: 3n,
      surface: "recovery",
      stage: "recovery_decision",
      code: "RUNNER_CRASHED",
      outcome: "failed",
      path: "decision",
      reason: "checkpoint_unsafe",
      traceId: "ab540a86deadbeef",
      sessionId: "sess_race",
    }, runner);

    assert.equal(calls.length, 2);
    assert.match(calls[0]!.sql, /INSERT INTO product_friction_events/);
    assert.match(calls[1]!.sql, /UPDATE product_friction_events/);
    const expectedCardKey = productFrictionEventKey({
      surface: "chat",
      stage: "problem_card",
      correlation: "sess_race:cmid_1",
    });
    assert.match(calls[1]!.sql, /WHERE stage = 'problem_card'/);
    assert.match(calls[1]!.sql, /AND reason IS NULL/);
    assert.match(calls[1]!.sql, /\$2::text IS NOT NULL AND trace_id = \$2/);
    assert.match(calls[1]!.sql, /\$3::text IS NOT NULL AND event_key = \$3/);
    assert.match(
      calls[1]!.sql,
      /AND \(\$4::bigint IS NULL OR user_id IS NULL OR user_id = \$4::bigint\)/,
    );
    assert.deepEqual(calls[1]!.params, ["checkpoint_unsafe", "ab540a86deadbeef", expectedCardKey, "3"]);

    // Production chatBridgeBootstrap writes recovery_decision with `${sessionId}:${cmid}` and no traceId:
    // Order B must still backfill the matching problem_card row via its deterministic event_key.
    calls.length = 0;
    await recordProductFrictionEvent({
      correlation: "sess_race:cmid_no_trace",
      userId: 3n,
      surface: "recovery",
      stage: "recovery_decision",
      code: "RUNNER_CRASHED",
      outcome: "failed",
      reason: "checkpoint_unsafe",
    }, runner);
    assert.equal(calls.length, 2, "colon correlation without traceId must backfill via problem_card event_key");
    assert.deepEqual(calls[1]!.params, [
      "checkpoint_unsafe",
      null,
      productFrictionEventKey({
        surface: "chat",
        stage: "problem_card",
        correlation: "sess_race:cmid_no_trace",
      }),
      "3",
    ]);

    // No extra queries when reason is missing/invalid, neither traceId nor colon correlation exists, or stage !== 'recovery_decision'
    calls.length = 0;
    await recordProductFrictionEvent({
      correlation: "sess_race:cmid_scheduled",
      userId: 3n,
      surface: "recovery",
      stage: "recovery_decision",
      code: "RUNNER_CRASHED",
      outcome: "pending",
      path: "decision",
      traceId: "ab540a86deadbeef",
    }, runner);
    await recordProductFrictionEvent({
      correlation: "opaque_corr_no_colon",
      userId: 3n,
      surface: "recovery",
      stage: "recovery_decision",
      code: "RUNNER_CRASHED",
      outcome: "failed",
      reason: "checkpoint_unsafe",
    }, runner);
    await recordProductFrictionEvent({
      correlation: "sess_race:cmid_bad_reason",
      userId: 3n,
      surface: "recovery",
      stage: "recovery_decision",
      code: "RUNNER_CRASHED",
      outcome: "failed",
      reason: "INVALID REASON",
      traceId: "ab540a86deadbeef",
    }, runner);
    await recordProductFrictionEvent({
      correlation: "sess_race:cmid_card",
      userId: 3n,
      surface: "chat",
      stage: "problem_card",
      code: "runner_crashed",
      outcome: "failed",
      reason: "checkpoint_unsafe",
      traceId: "ab540a86deadbeef",
    }, runner);
    assert.equal(calls.length, 4, "each non-qualifying call must execute only its primary UPSERT");

    // Backfill failure never rejects primary recordProductFrictionEvent write
    let count = 0;
    const failingBackfillRunner: QueryRunner = {
      async query() {
        count += 1;
        if (count === 2) throw new Error("transient backfill failure");
        return { rows: [], rowCount: 1, command: "INSERT", oid: 0, fields: [] };
      },
    };
    await assert.doesNotReject(() =>
      recordProductFrictionEvent({
        correlation: "sess_race:cmid_resilient",
        userId: 3n,
        surface: "recovery",
        stage: "recovery_decision",
        code: "RUNNER_CRASHED",
        outcome: "failed",
        reason: "checkpoint_unsafe",
        traceId: "ab540a86deadbeef",
      }, failingBackfillRunner),
    );
    assert.equal(count, 2);
  });
});
