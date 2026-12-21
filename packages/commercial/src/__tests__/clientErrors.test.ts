import assert from "node:assert/strict";
import { createHmac } from "node:crypto";
import { Readable } from "node:stream";
import { afterEach, describe, test } from "node:test";

import { resetPool, setPoolOverride } from "../db/index.js";
import {
  classifyClientFrictionPersistError,
  classifyTurnFailureFrictionReason,
  handleClientErrorReport,
  isBrowserFirstTextPaintNamespace,
  isBrowserFirstTextPaintReport,
  normalizeClientFrictionReport,
  resolveOwnedFirstTextPaintAttribution,
  resolveProblemCardDecisionReason,
  resolveTurnFailureFrictionReason,
} from "../http/clientErrors.js";
import { productFrictionEventKey } from "../productFriction/events.js";

afterEach(async () => {
  await resetPool();
});

function signTestJwt(sub: string, secret: string): string {
  const header = Buffer.from(JSON.stringify({ alg: "HS256", typ: "JWT" })).toString("base64url");
  const payload = Buffer.from(
    JSON.stringify({ sub, role: "user", exp: Math.floor(Date.now() / 1000) + 3600 }),
  ).toString("base64url");
  const sig = createHmac("sha256", secret).update(`${header}.${payload}`).digest("base64url");
  return `${header}.${payload}.${sig}`;
}

describe("client friction normalization", () => {
  test("keeps stable classifications and drops every raw browser field", () => {
    const normalized = normalizeClientFrictionReport({
      event_id: "event_1",
      surface: "auth",
      stage: "refresh",
      code: "REFRESH_RACE",
      outcome: "recovered",
      attempts: 2,
      latency_ms: 180,
      trace_id: "trace_1",
      session_id: "session_1",
      entity_slug: "skill.one",
      model: "qwen3.7-max",
      provider: "opencodego",
      client_build: "abc-123",
      browser_family: "chrome",
      device_class: "desktop",
      message: "DO_NOT_PERSIST message",
      stack: "DO_NOT_PERSIST stack",
      path: "/private/conversation",
      url: "https://example.invalid/private",
      user_agent: "DO_NOT_PERSIST ua",
      details: { secret: "DO_NOT_PERSIST" },
    }, "fallback");

    assert.deepEqual(normalized, {
      correlation: "event_1",
      surface: "auth",
      stage: "refresh",
      code: "REFRESH_RACE",
      outcome: "recovered",
      attempts: 2,
      latencyMs: 180,
      model: "qwen3.7-max",
      provider: "opencodego",
      clientBuild: "abc-123",
      browserFamily: "chrome",
      deviceClass: "desktop",
      traceId: "trace_1",
      sessionId: "session_1",
      entitySlug: "skill.one",
      errorName: null,
      scriptRef: null,
      lineNo: null,
      colNo: null,
      errorFingerprint: null,
      presentation: null,
      path: null,
      reason: null,
    });
    assert.equal(JSON.stringify(normalized).includes("DO_NOT_PERSIST"), false);
  });

  test("keeps bounded error location identifiers and rejects free text (0248)", () => {
    const accepted = normalizeClientFrictionReport({
      surface: "client",
      stage: "runtime",
      code: "JS_ERROR",
      error_name: "TypeError",
      script_ref: "index-Ab3xY9.js",
      line_no: 1234,
      col_no: 56,
      error_fingerprint: "9f3a1c20",
    }, "fallback");
    assert.equal(accepted.errorName, "TypeError");
    assert.equal(accepted.scriptRef, "index-Ab3xY9.js");
    assert.equal(accepted.lineNo, 1234);
    assert.equal(accepted.colNo, 56);
    assert.equal(accepted.errorFingerprint, "9f3a1c20");

    const rejected = normalizeClientFrictionReport({
      surface: "client",
      stage: "runtime",
      code: "JS_ERROR",
      error_name: "has spaces DO_NOT_PERSIST",
      script_ref: "https://example.invalid/private/path.js",
      line_no: -1,
      col_no: 10_000_001,
      error_fingerprint: "UPPER-not-hex",
    }, "fallback");
    assert.equal(rejected.errorName, null);
    assert.equal(rejected.scriptRef, null);
    assert.equal(rejected.lineNo, null);
    assert.equal(rejected.colNo, null);
    assert.equal(rejected.errorFingerprint, null);
    assert.equal(JSON.stringify(rejected).includes("DO_NOT_PERSIST"), false);
  });

  test("keeps lowercase semantic error codes used by the browser contract", () => {
    const normalized = normalizeClientFrictionReport({
      surface: "chat",
      stage: "recovery",
      code: "context_too_long",
      outcome: "failed",
    }, "fallback");
    assert.equal(normalized.code, "context_too_long");
  });

  test("recognizes only the bounded browser first-text paint codes", () => {
    const base = normalizeClientFrictionReport({
      event_id: "paint_1",
      surface: "webchat",
      stage: "first_text_paint",
      code: "FIRST_TEXT_PAINT",
      outcome: "succeeded",
      latency_ms: 31000,
      trace_id: "a".repeat(32),
      session_id: "session_1",
    }, "fallback");
    assert.equal(isBrowserFirstTextPaintNamespace(base), true);
    assert.equal(isBrowserFirstTextPaintReport(base), true);
    assert.equal(isBrowserFirstTextPaintReport({ ...base, code: "FIRST_TEXT_FRAME" }), false);
    assert.equal(isBrowserFirstTextPaintReport({ ...base, outcome: "failed" }), false);
    assert.equal(isBrowserFirstTextPaintReport({ ...base, surface: "chat" }), false);
  });

  test("reserved paint namespace rejects malformed reports before any ownership query", async () => {
    const query = async () => {
      assert.fail("reserved malformed paint report must not query or persist");
    };
    for (const body of [
      {
        surface: "webchat", stage: "first_text_paint", code: "FIRST_TEXT_PAINT",
        trace_id: "c".repeat(32), session_id: "session_3", latency_ms: 1,
      },
      {
        surface: "webchat", stage: "first_text_paint", code: "OTHER_CODE",
        outcome: "succeeded", trace_id: "c".repeat(32), session_id: "session_3", latency_ms: 1,
      },
    ]) {
      const report = normalizeClientFrictionReport(body, "fallback");
      assert.equal(isBrowserFirstTextPaintNamespace(report), true);
      assert.equal(isBrowserFirstTextPaintReport(report), false);
      assert.equal(
        await resolveOwnedFirstTextPaintAttribution(report, 3n, { query } as never),
        null,
      );
    }
  });

  test("paint attribution joins trace + dispatch session + user as one exact turn", async () => {
    const calls: Array<{ sql: string; params: readonly unknown[] | undefined }> = [];
    const runner = {
      async query(sql: string, params?: readonly unknown[]) {
        calls.push({ sql, params });
        return { rows: [{ model: "gpt-5.6-sol-1m", provider: "openai" }], rowCount: 1 };
      },
    };
    const report = normalizeClientFrictionReport({
      event_id: "paint_2",
      surface: "webchat",
      stage: "first_text_paint",
      code: "FIRST_TEXT_PAINT",
      outcome: "succeeded",
      latency_ms: 32000,
      trace_id: "b".repeat(32),
      session_id: "session_2",
    }, "fallback");
    assert.deepEqual(
      await resolveOwnedFirstTextPaintAttribution(report, 3n, runner as never),
      { model: "gpt-5.6-sol-1m", provider: "openai" },
    );
    assert.equal(calls.length, 1);
    assert.match(calls[0]!.sql, /JOIN turn_dispatches d/);
    assert.match(calls[0]!.sql, /d\.session_id=\$3/);
    assert.match(calls[0]!.sql, /t\.user_id=\$2::bigint/);
    assert.deepEqual(calls[0]!.params, ["b".repeat(32), "3", "session_2"]);
  });

  test("invalid tokens collapse to bounded defaults", () => {
    const normalized = normalizeClientFrictionReport({
      surface: "../../raw",
      type: "has spaces",
      code: "lowercase raw text",
      outcome: "invented",
      event_id: "contains spaces",
      model: "x".repeat(129),
      provider: "UPPERCASE",
      browser_family: "bad/slash",
      device_class: "watch",
      entity_slug: "contains spaces",
    }, "fallback_id");
    assert.equal(normalized.correlation, "fallback_id");
    assert.equal(normalized.surface, "client");
    assert.equal(normalized.stage, "runtime");
    assert.equal(normalized.code, "CLIENT_UNKNOWN");
    assert.equal(normalized.outcome, "failed");
    assert.equal(normalized.model, null);
    assert.equal(normalized.provider, null);
    assert.equal(normalized.browserFamily, null);
    assert.equal(normalized.deviceClass, "unknown");
    assert.equal(normalized.entitySlug, null);
  });

  test("problem_card correlation with colon is accepted and outranks event_id", () => {
    const normalized = normalizeClientFrictionReport({
      event_id: "event_1",
      correlation: "sess-abc:cmid-with:colons_1",
      surface: "chat",
      stage: "problem_card",
      code: "upstream_failed",
      outcome: "pending",
    }, "fallback");
    assert.equal(normalized.correlation, "sess-abc:cmid-with:colons_1");
    assert.equal(normalized.surface, "chat");
    assert.equal(normalized.stage, "problem_card");
  });

  test("correlation is ignored outside chat/problem_card and falls back to event_id", () => {
    const normalized = normalizeClientFrictionReport({
      event_id: "event_1",
      correlation: "sess-abc:cmid-should-be-ignored",
      surface: "chat",
      stage: "recovery",
      code: "upstream_failed",
      outcome: "failed",
    }, "fallback");
    assert.equal(normalized.correlation, "event_1");
  });

  test("presentation/path/reason accept CHECK-identical tokens and drop illegal ones without rejecting the report", () => {
    const accepted = normalizeClientFrictionReport({
      surface: "chat",
      stage: "problem_card",
      code: "upstream_failed",
      outcome: "failed",
      presentation: "red",
      path: "decision_timeout",
      reason: "not_recoverable",
    }, "fallback");
    assert.equal(accepted.presentation, "red");
    assert.equal(accepted.path, "decision_timeout");
    assert.equal(accepted.reason, "not_recoverable");

    const dropped = normalizeClientFrictionReport({
      surface: "chat",
      stage: "problem_card",
      code: "upstream_failed",
      outcome: "failed",
      presentation: "purple",
      path: "Decision-Timeout",
      reason: "has spaces",
    }, "fallback");
    assert.equal(dropped.code, "upstream_failed");
    assert.equal(dropped.outcome, "failed");
    assert.equal(dropped.presentation, null);
    assert.equal(dropped.path, null);
    assert.equal(dropped.reason, null);

    const omitted = normalizeClientFrictionReport({
      surface: "chat",
      stage: "problem_card",
      code: "upstream_failed",
      outcome: "pending",
    }, "fallback");
    assert.equal(omitted.presentation, null);
    assert.equal(omitted.path, null);
    assert.equal(omitted.reason, null);
  });

  test("illegal path does not reject the whole report", () => {
    const normalized = normalizeClientFrictionReport({
      event_id: "event_keep",
      surface: "chat",
      stage: "problem_card",
      code: "upstream_failed",
      outcome: "failed",
      path: "/private/conversation",
    }, "fallback");
    assert.equal(normalized.correlation, "event_keep");
    assert.equal(normalized.code, "upstream_failed");
    assert.equal(normalized.path, null);
  });

  test("persist failures expose bounded structure without leaking raw database detail", () => {
    const err = Object.assign(new Error("DO_NOT_LOG rejected row contains private values"), {
      code: "23514",
      constraint: "product_friction_events_code_check",
      detail: "DO_NOT_LOG row=(secret)",
    });
    const classified = classifyClientFrictionPersistError(err);
    assert.deepEqual(classified, {
      errorClass: "Error",
      errorCode: "23514",
      errorConstraint: "product_friction_events_code_check",
    });
    assert.equal(JSON.stringify(classified).includes("DO_NOT_LOG"), false);

    assert.deepEqual(
      classifyClientFrictionPersistError({
        code: "bad code with spaces",
        constraint: "../../unsafe",
      }),
      { errorClass: "object", errorCode: null, errorConstraint: null },
    );
  });

  test("turn_error with trace_id uses deterministic traceId correlation across tabs, ignoring random event_id", () => {
    const tab1 = normalizeClientFrictionReport({
      event_id: "tab1_random_uuid_1111",
      surface: "chat",
      stage: "turn_error",
      code: "RUNNER_CRASHED",
      outcome: "failed",
      trace_id: "ffdd4acf11223344",
      session_id: "sess_multi_tab",
    }, "fallback_1");
    const tab2 = normalizeClientFrictionReport({
      event_id: "tab2_random_uuid_2222",
      surface: "chat",
      stage: "turn_error",
      code: "RUNNER_CRASHED",
      outcome: "failed",
      trace_id: "ffdd4acf11223344",
      session_id: "sess_multi_tab",
    }, "fallback_2");

    assert.equal(tab1.correlation, "ffdd4acf11223344");
    assert.equal(tab2.correlation, "ffdd4acf11223344");
    assert.equal(
      productFrictionEventKey(tab1),
      productFrictionEventKey(tab2),
      "two tabs reporting the same failed trace_id must converge to one event_key",
    );
  });

  test("turn_error without trace_id falls back to event_id and problem_card behavior is unchanged", () => {
    const noTrace = normalizeClientFrictionReport({
      event_id: "event_no_trace_1",
      surface: "chat",
      stage: "turn_error",
      code: "ENGINE_ERROR",
      outcome: "failed",
      session_id: "sess_1",
    }, "fallback_id");
    assert.equal(noTrace.correlation, "event_no_trace_1");

    const invalidTrace = normalizeClientFrictionReport({
      event_id: "event_bad_trace_1",
      surface: "chat",
      stage: "turn_error",
      code: "ENGINE_ERROR",
      outcome: "failed",
      trace_id: "invalid trace with spaces",
    }, "fallback_id");
    assert.equal(invalidTrace.correlation, "event_bad_trace_1");

    const cardWithExplicit = normalizeClientFrictionReport({
      event_id: "card_evt_1",
      correlation: "sess_1:cmid_root_1",
      surface: "chat",
      stage: "problem_card",
      code: "runner_crashed",
      outcome: "failed",
      trace_id: "ab540a8699887766",
    }, "fallback_id");
    assert.equal(cardWithExplicit.correlation, "sess_1:cmid_root_1");

    const cardWithoutExplicit = normalizeClientFrictionReport({
      event_id: "card_evt_2",
      surface: "chat",
      stage: "problem_card",
      code: "runner_crashed",
      outcome: "failed",
      trace_id: "ab540a8699887766",
    }, "fallback_id");
    assert.equal(cardWithoutExplicit.correlation, "card_evt_2");
  });

  test("problem_card without reason resolves prior recovery_decision reason and handleClientErrorReport persists it", async () => {
    const calls: Array<{ sql: string; params: readonly unknown[] | undefined }> = [];
    const runner = {
      async query(sql: string, params?: readonly unknown[]) {
        calls.push({ sql, params });
        if (sql.includes("FROM product_friction_events") && sql.includes("stage = 'recovery_decision'")) {
          return { rows: [{ reason: "checkpoint_unsafe" }], rowCount: 1 };
        }
        return { rows: [], rowCount: 0 };
      },
    };

    const cardMissingReason = normalizeClientFrictionReport({
      event_id: "evt_card_1",
      correlation: "sess_race:cmid_root_1",
      surface: "chat",
      stage: "problem_card",
      code: "runner_crashed",
      outcome: "failed",
      path: "decision_timeout",
      presentation: "red",
      trace_id: "ab540a8612345678",
      session_id: "sess_race",
    }, "fallback");

    const resolved = await resolveProblemCardDecisionReason(
      cardMissingReason,
      3n,
      runner as never,
    );
    assert.equal(resolved, "checkpoint_unsafe");
    assert.equal(calls.length, 1);
    assert.match(calls[0]!.sql, /stage = 'recovery_decision'/);
    assert.match(calls[0]!.sql, /user_id = \$2::bigint/);
    assert.deepEqual(calls[0]!.params, [
      "ab540a8612345678",
      "3",
      productFrictionEventKey({
        surface: "recovery",
        stage: "recovery_decision",
        correlation: "sess_race:cmid_root_1",
      }),
    ]);

    // Already-populated reason or non-problem_card stage skips DB lookup completely
    calls.length = 0;
    assert.equal(
      await resolveProblemCardDecisionReason(
        { ...cardMissingReason, reason: "source_not_latest" },
        3n,
        runner as never,
      ),
      null,
    );
    assert.equal(
      await resolveProblemCardDecisionReason(
        { ...cardMissingReason, stage: "turn_error" },
        3n,
        runner as never,
      ),
      null,
    );
    assert.equal(calls.length, 0);

    // Query error falls back to null without rejecting telemetry path
    const failingRunner = {
      async query() {
        throw new Error("db unavailable");
      },
    };
    assert.equal(
      await resolveProblemCardDecisionReason(cardMissingReason, 3n, failingRunner as never),
      null,
    );

    // End-to-end handleClientErrorReport persists enriched reason onto problem_card upsert
    const persistedCalls: Array<{ sql: string; params: readonly unknown[] | undefined }> = [];
    setPoolOverride({
      async end() {},
      async query(sql: string, params?: readonly unknown[]) {
        persistedCalls.push({ sql, params });
        if (sql.includes("FROM turn_traces t")) {
          return {
            rows: [{ model: "antigravity-gemini-4-neon-remote", provider: "antigravity", latency_ms: 42000 }],
            rowCount: 1,
          };
        }
        if (sql.includes("FROM product_friction_events") && sql.includes("stage = 'recovery_decision'")) {
          return { rows: [{ reason: "checkpoint_unsafe" }], rowCount: 1 };
        }
        return { rows: [], rowCount: 1 };
      },
    } as never);

    const secret = "test-jwt-secret-ocv5-1412";
    const token = signTestJwt("3", secret);
    const payload = JSON.stringify({
      event_id: "evt_card_e2e",
      correlation: "sess_race:cmid_root_1",
      surface: "chat",
      stage: "problem_card",
      code: "runner_crashed",
      outcome: "failed",
      path: "decision_timeout",
      presentation: "red",
      trace_id: "ab540a8612345678",
      session_id: "sess_race",
    });
    const req = Object.assign(Readable.from([Buffer.from(payload)]), {
      method: "POST",
      url: "/api/client-errors",
      headers: {
        authorization: `Bearer ${token}`,
        "content-type": "application/json",
      },
    });
    let resBody = "";
    const res = {
      statusCode: 0,
      setHeader() {},
      end(chunk?: string) {
        resBody = chunk ?? "";
        return this;
      },
    };
    const ctx = {
      requestId: "req_1412",
      clientIp: "127.0.0.1",
      log: { info() {}, warn() {}, error() {}, debug() {} },
    };
    const deps = {
      jwtSecret: secret,
      redis: {
        async incr() {
          return 1;
        },
        async expire() {
          return 1;
        },
        async ttl() {
          return 60;
        },
      },
    };

    await handleClientErrorReport(req as never, res as never, ctx as never, deps as never);
    assert.equal(res.statusCode, 200);
    assert.equal(JSON.parse(resBody).ok, true);
    const upsertCall = persistedCalls.find((c) => c.sql.includes("INSERT INTO product_friction_events"));
    assert.ok(upsertCall, "expected UPSERT into product_friction_events");
    assert.equal(upsertCall.params?.[23], "checkpoint_unsafe");
  });

  test("OCV5-1275 / OCV5-194: RUNNER_CRASHED and DISPATCH_NOT_ACCEPTED backfill bounded dispatch-derived reason when reason is null", async () => {
    assert.equal(
      classifyTurnFailureFrictionReason("DISPATCH_NOT_ACCEPTED", {
        outcome: "not_accepted",
        failure_code: "DISPATCH_NOT_ACCEPTED",
        owner_id: "bridge-admission-handoff",
        conflict_reason: null,
        was_accepted: false,
        was_visible: false,
        has_shutdown_ctx: false,
        runtime_kind: "docker",
      }),
      "ws_closed_during_admission",
    );
    assert.equal(
      classifyTurnFailureFrictionReason("DISPATCH_NOT_ACCEPTED", {
        outcome: "not_accepted",
        failure_code: "DISPATCH_NOT_ACCEPTED",
        owner_id: "turn-dispatch-reconciler",
        conflict_reason: null,
        was_accepted: false,
        was_visible: false,
        has_shutdown_ctx: false,
        runtime_kind: "docker",
      }),
      "admitted_lease_expired",
    );
    assert.equal(
      classifyTurnFailureFrictionReason("RUNNER_CRASHED", {
        outcome: "crashed",
        failure_code: "RUNNER_CRASHED",
        owner_id: "bridge-1",
        conflict_reason: null,
        was_accepted: true,
        was_visible: false,
        has_shutdown_ctx: false,
        runtime_kind: "docker",
      }),
      "crashed_before_first_visible",
    );
    assert.equal(
      classifyTurnFailureFrictionReason("RUNNER_CRASHED", {
        outcome: "crashed",
        failure_code: "RUNNER_CRASHED",
        owner_id: "bridge-1",
        conflict_reason: null,
        was_accepted: true,
        was_visible: true,
        has_shutdown_ctx: false,
        runtime_kind: "docker",
      }),
      "crashed_after_first_visible",
    );
    assert.equal(
      classifyTurnFailureFrictionReason("RUNNER_CRASHED", {
        outcome: "crashed",
        failure_code: "RUNNER_CRASHED",
        owner_id: "bridge-1",
        conflict_reason: null,
        was_accepted: true,
        was_visible: false,
        has_shutdown_ctx: true,
        runtime_kind: "docker",
      }),
      "carrier_shutdown",
    );

    const runner = {
      async query(sql: string) {
        if (sql.includes("FROM turn_traces t") && sql.includes("JOIN turn_dispatches d")) {
          return {
            rows: [{
              outcome: "crashed",
              failure_code: "RUNNER_CRASHED",
              owner_id: "bridge-1",
              conflict_reason: null,
              was_accepted: true,
              was_visible: false,
              has_shutdown_ctx: false,
              runtime_kind: "docker",
            }],
            rowCount: 1,
          };
        }
        return { rows: [], rowCount: 0 };
      },
    };
    const report = normalizeClientFrictionReport({
      event_id: "evt_rc_1",
      surface: "chat",
      stage: "turn_error",
      code: "RUNNER_CRASHED",
      outcome: "failed",
      trace_id: "ab540a8612345678",
      session_id: "sess_rc",
    }, "fb");
    assert.equal(
      await resolveTurnFailureFrictionReason(report, 3n, runner as never),
      "crashed_before_first_visible",
    );
    assert.equal(
      await resolveTurnFailureFrictionReason({ ...report, reason: "checkpoint_unsafe" }, 3n, runner as never),
      null,
    );
  });
});
