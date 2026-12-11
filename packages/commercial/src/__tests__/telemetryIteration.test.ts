import assert from "node:assert/strict";
import { afterEach, describe, test } from "node:test";

import {
  durableMetricSnapshotForTest,
  observeDurableHistogram,
  resetDurableMetricRollupsForTest,
} from "../admin/durableMetricRollups.js";
import {
  insertTurnObservation,
  type TurnObservationBody,
} from "../http/internalTurnObservation.js";
import {
  extractFirstVisibleAttribution,
  extractResponseVisibilityMilestones,
  recordUpstreamPerformance,
  RemoteUpstreamPerformanceTracker,
  TurnResponseMilestoneTracker,
} from "../ws/turnPerformance.js";

const savedEnabled = process.env.OC_DURABLE_METRIC_ROLLUPS;
afterEach(() => {
  resetDurableMetricRollupsForTest();
  if (savedEnabled === undefined) delete process.env.OC_DURABLE_METRIC_ROLLUPS;
  else process.env.OC_DURABLE_METRIC_ROLLUPS = savedEnabled;
});

describe("telemetry iteration primitives", () => {
  test("durable histograms collapse model ids to a closed family label", () => {
    process.env.OC_DURABLE_METRIC_ROLLUPS = "1";
    assert.equal(observeDurableHistogram(
      "anthropic_proxy_ttft_seconds",
      "gpt-private-user-controlled-suffix",
      [0.5, 1, 2],
      0.75,
      1_780_000_000_000,
    ), true);
    assert.deepEqual(durableMetricSnapshotForTest(), [{
      metric: "anthropic_proxy_ttft_seconds",
      labels: { family: "gpt" },
      counts: [0, 1, 1, 1],
      sampleCount: 1,
    }]);
  });

  test("first-visible excludes status frames and classifies visible blocks", () => {
    assert.equal(extractFirstVisibleAttribution({
      type: "outbound.turn_status",
      traceId: "a".repeat(32),
    }), null);
    assert.deepEqual(extractFirstVisibleAttribution({
      type: "outbound.message",
      traceId: "b".repeat(32),
      blocks: [{ kind: "thinking", text: "x" }],
    }), { traceId: "b".repeat(32), kind: "thinking" });
    for (const visibleKind of ["plan", "goal", "delegate_progress"] as const) {
      assert.deepEqual(extractFirstVisibleAttribution({
        type: "outbound.message",
        traceId: "c".repeat(32),
        blocks: [{ kind: visibleKind }],
      }), { traceId: "c".repeat(32), kind: "agent" });
    }
    assert.deepEqual(extractFirstVisibleAttribution({
      type: "outbound.message",
      traceId: "d".repeat(32),
      blocks: [{ kind: "tool_use", toolName: "Read" }],
    }), { traceId: "d".repeat(32), kind: "tool" });
  });

  test("response milestones independently classify non-empty thinking/text and final-only text", () => {
    const traceId = "e".repeat(32);
    assert.deepEqual(extractResponseVisibilityMilestones({
      type: "outbound.message",
      traceId,
      peer: { id: "session_1" },
      blocks: [
        { kind: "thinking", text: "  " },
        { kind: "thinking", text: "reason" },
        { kind: "text", text: "answer" },
      ],
      isFinal: true,
    }), {
      traceId,
      sessionId: "session_1",
      hasThinking: true,
      hasText: true,
      isFinal: true,
    });
    assert.equal(extractResponseVisibilityMilestones({ type: "outbound.turn_status", traceId }), null);
  });

  test("turn milestone tracker records thinking/text once, then clears after final", async () => {
    const calls: Array<{ sql: string; params: readonly unknown[] }> = [];
    const pool = {
      query: async (sql: string, params: readonly unknown[]) => {
        calls.push({ sql, params });
        return { rows: [], rowCount: 1 };
      },
    } as never;
    const traceId = "f".repeat(32);
    const tracker = new TurnResponseMilestoneTracker();
    tracker.begin({
      traceId,
      sessionId: "session_1",
      model: "gpt-5.6-sol",
      userId: 3n,
      startedAtMs: 1000,
    });
    tracker.observe({
      type: "outbound.message", traceId, peer: { id: "session_1" },
      blocks: [{ kind: "thinking", text: "reason" }], isFinal: false,
    }, pool, undefined, 1500);
    tracker.observe({
      type: "outbound.message", traceId, peer: { id: "session_1" },
      blocks: [{ kind: "thinking", text: "more" }, { kind: "text", text: "answer" }], isFinal: true,
    }, pool, undefined, 2200);
    tracker.observe({
      type: "outbound.message", traceId, peer: { id: "session_1" },
      blocks: [{ kind: "text", text: "duplicate" }], isFinal: true,
    }, pool, undefined, 2500);
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal(calls.length, 2);
    assert.deepEqual(calls.map((call) => call.params.slice(1, 8)), [
      ["3", "webchat", "first_thinking_frame", "FIRST_THINKING_FRAME", "succeeded", 1, 500],
      ["3", "webchat", "first_text_frame", "FIRST_TEXT_FRAME", "succeeded", 1, 1200],
    ]);
    assert.deepEqual(calls.map((call) => call.params.slice(11, 13)), [
      [null, null],
      [null, null],
    ]);
  });

  test("turn observation insert is event-id idempotent and updates linked trace", async () => {
    const calls: Array<{ sql: string; params?: readonly unknown[] }> = [];
    const deps = {
      identityRepo: {} as never,
      queryRunner: {
        async query<Row>(sql: string, params?: readonly unknown[]) {
          calls.push({ sql, params });
          return { rows: [{ inserted: true }] as Row[], rowCount: 1 };
        },
      },
    };
    const body: TurnObservationBody = {
      schemaVersion: 1,
      eventId: "evt-1",
      sessionKey: "agent:main:webchat:dm:s1",
      agentId: "main",
      traceId: "c".repeat(32),
      model: "gpt-5.6-sol",
      durationMs: 1200,
      toolCalls: 2,
      runtimeSourceCommit: "d".repeat(40),
      runtimeBootHash: "e".repeat(12),
      timestamp: Date.now(),
    };
    assert.deepEqual(await insertTurnObservation(deps, 3, 7, body), { duplicate: false });
    assert.match(calls[0]!.sql, /ON CONFLICT \(event_id\) DO NOTHING/);
    assert.match(calls[0]!.sql, /UPDATE turn_traces/);
    assert.match(calls[0]!.sql, /EXISTS \(SELECT 1 FROM inserted\)/);
    assert.equal(calls[0]!.params?.[3], body.traceId);
  });

  test("remote upstream performance tracker records TTFT and stream_ms on remote_pool turns", async () => {
    const calls: Array<{ sql: string; params: readonly unknown[] }> = [];
    const pool = {
      query: async (sql: string, params: readonly unknown[]) => {
        calls.push({ sql, params });
        return { rows: [], rowCount: 1 };
      },
    } as never;
    const tracker = new RemoteUpstreamPerformanceTracker();
    const traceId = "1".repeat(32);
    const dispatchId = "11111111-1111-4111-8111-111111111111";
    tracker.begin({
      traceId,
      clientMessageId: "cm-remote-1",
      sessionId: "sess-remote-1",
      requestId: "req-remote-1",
      dispatchId,
      userId: 42n,
      model: "antigravity-gemini-4-neon-remote",
      startedAtMs: 1_000,
    });
    // Status frames do not count as first visible.
    tracker.observeOutboundFrame({ type: "outbound.turn_status", traceId }, pool, undefined, 1_100);
    // First visible thinking block sets TTFT = 450ms.
    tracker.observeOutboundFrame({
      type: "outbound.message",
      traceId,
      peer: { id: "sess-remote-1" },
      blocks: [{ kind: "thinking", text: "planning" }],
      isFinal: false,
    }, pool, undefined, 1_450);
    // Terminal text block records ttft=450ms, stream=1300ms, outcome=success.
    tracker.observeOutboundFrame({
      type: "outbound.message",
      traceId,
      peer: { id: "sess-remote-1" },
      blocks: [{ kind: "text", text: "done" }],
      isFinal: true,
    }, pool, undefined, 2_300);
    // Duplicate terminal frame or late receipt after settlement is ignored.
    tracker.observeOutboundFrame({
      type: "outbound.message",
      traceId,
      peer: { id: "sess-remote-1" },
      blocks: [{ kind: "text", text: "duplicate" }],
      isFinal: true,
    }, pool, undefined, 2_900);
    tracker.observeTerminalReceipt({
      clientMessageId: "cm-remote-1",
      dispatchId,
      sessionId: "sess-remote-1",
      outcome: "completed",
    }, pool, undefined, 3_000);
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal(calls.length, 1);
    assert.match(calls[0]!.sql, /INSERT INTO turn_upstream_performance/);
    assert.deepEqual(calls[0]!.params.slice(0, 7), [
      "req-remote-1",
      "42",
      dispatchId,
      "antigravity-gemini-4-neon-remote",
      450,
      1_300,
      "success",
    ]);
  });

  test("remote upstream performance tracker handles outbound.error, terminal receipts, and PG failures safely", async () => {
    const calls: Array<{ sql: string; params: readonly unknown[] }> = [];
    const warns: Array<{ msg: string; fields?: Record<string, unknown> }> = [];
    const pool = {
      query: async (sql: string, params: readonly unknown[]) => {
        calls.push({ sql, params });
        return { rows: [], rowCount: 1 };
      },
    } as never;
    const tracker = new RemoteUpstreamPerformanceTracker();
    const dispatchA = "22222222-2222-4222-8222-222222222222";
    const dispatchB = "33333333-3333-4333-8333-333333333333";
    tracker.begin({
      traceId: "2".repeat(32),
      clientMessageId: "cm-err",
      sessionId: "sess-err",
      requestId: "req-err",
      dispatchId: dispatchA,
      userId: 7n,
      model: "claude-opus-4-7-remote",
      startedAtMs: 5_000,
    });
    tracker.observeOutboundFrame({
      type: "outbound.error",
      clientMessageId: "cm-err",
      peer: { id: "sess-err" },
      code: "UPSTREAM_TIMEOUT",
    }, pool, undefined, 5_800);

    tracker.begin({
      traceId: "3".repeat(32),
      clientMessageId: "cm-int",
      sessionId: "sess-int",
      requestId: "req-int",
      dispatchId: dispatchB,
      userId: 7n,
      model: "gpt-6.2-astra-remote",
      startedAtMs: 6_000,
    });
    tracker.observeTerminalReceipt({
      clientMessageId: "cm-int",
      dispatchId: dispatchB,
      sessionId: "sess-int",
      outcome: "interrupted",
    }, pool, undefined, 6_650);
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal(calls.length, 2);
    assert.deepEqual(calls[0]!.params.slice(0, 7), [
      "req-err", "7", dispatchA, "claude-opus-4-7-remote", null, 800, "error",
    ]);
    assert.deepEqual(calls[1]!.params.slice(0, 7), [
      "req-int", "7", dispatchB, "gpt-6.2-astra-remote", null, 650, "aborted",
    ]);

    // Sync throw + async reject must never throw out of recordUpstreamPerformance.
    const syncThrowPool = {
      query: () => {
        throw new Error("sync pg failure");
      },
    } as never;
    const asyncRejectPool = {
      query: () => Promise.reject(new Error("async pg failure")),
    } as never;
    assert.doesNotThrow(() =>
      recordUpstreamPerformance(
        syncThrowPool,
        (msg, fields) => warns.push({ msg, fields }),
        {
          requestId: "req-sync-fail",
          userId: 7n,
          dispatchId: dispatchA,
          model: "antigravity-gemini-4-neon-remote",
          ttftMs: 100,
          streamMs: 500,
          outcome: "success",
        },
      ),
    );
    assert.doesNotThrow(() =>
      recordUpstreamPerformance(
        asyncRejectPool,
        (msg, fields) => warns.push({ msg, fields }),
        {
          requestId: "req-async-fail",
          userId: 7n,
          dispatchId: dispatchA,
          model: "antigravity-gemini-4-neon-remote",
          ttftMs: 100,
          streamMs: 500,
          outcome: "success",
        },
      ),
    );
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal(warns.length, 2);
    assert.equal(warns[0]!.msg, "turn upstream performance record failed");
    assert.equal(warns[1]!.msg, "turn upstream performance record failed");
  });

  test("OCV5-1154 milestone tracker strictly prioritizes clientDeviceClass over UA and preserves it across absent-UA Redis reconnect", async () => {
    const calls: Array<{ sql: string; params: readonly unknown[] }> = [];
    const pool = {
      query: async (sql: string, params: readonly unknown[]) => {
        calls.push({ sql, params });
        return { rows: [], rowCount: 1 };
      },
    } as never;
    const kv = new Map<string, string>();
    const hashes = new Map<string, Set<string>>();
    const redis = {
      async get(key: string) { return kv.get(key) ?? null; },
      async set(key: string, value: string) { kv.set(key, value); return "OK"; },
      async hsetnx(key: string, field: string) {
        let set = hashes.get(key);
        if (!set) { set = new Set(); hashes.set(key, set); }
        if (set.has(field)) return 0;
        set.add(field);
        return 1;
      },
    };

    // 1) Desktop UA + tablet viewport (narrow desktop window)
    const desktopConn = new TurnResponseMilestoneTracker(
      2048,
      { browserFamily: "chrome", deviceClass: "desktop" },
      redis,
    );
    const tDesktopTablet = "a1".repeat(16);
    desktopConn.begin({
      traceId: tDesktopTablet,
      sessionId: "sess_parity_1",
      model: "gpt-6-astra",
      userId: 11n,
      startedAtMs: 1_000,
      clientDeviceClass: "tablet",
    });
    desktopConn.observe({
      type: "outbound.message",
      traceId: tDesktopTablet,
      peer: { id: "sess_parity_1" },
      blocks: [{ kind: "text", text: "narrow desktop" }],
      isFinal: true,
    }, pool, undefined, 1_150);

    // 2) Mobile iOS UA + tablet viewport
    const mobileConn = new TurnResponseMilestoneTracker(
      2048,
      { browserFamily: "chrome_ios", deviceClass: "mobile" },
      redis,
    );
    const tMobileTablet = "b2".repeat(16);
    mobileConn.begin({
      traceId: tMobileTablet,
      sessionId: "sess_parity_2",
      model: "gpt-6-astra",
      userId: 11n,
      startedAtMs: 2_000,
      clientDeviceClass: "tablet",
    });
    mobileConn.observe({
      type: "outbound.message",
      traceId: tMobileTablet,
      peer: { id: "sess_parity_2" },
      blocks: [{ kind: "text", text: "ios tablet viewport" }],
      isFinal: true,
    }, pool, undefined, 2_180);

    // 3) Reconnect with absent UA recovers in-flight turn from Redis L2 without NULL
    const tReconnect = "c3".repeat(16);
    desktopConn.begin({
      traceId: tReconnect,
      sessionId: "sess_parity_1",
      model: "gpt-6-astra",
      userId: 11n,
      startedAtMs: 3_000,
      clientDeviceClass: "desktop",
    });
    await new Promise((resolve) => setImmediate(resolve));

    const noUaReconnectConn = new TurnResponseMilestoneTracker(2048, undefined, redis);
    noUaReconnectConn.observe({
      type: "outbound.message",
      traceId: tReconnect,
      peer: { id: "sess_parity_1" },
      blocks: [{ kind: "text", text: "reconnected no UA" }],
      isFinal: true,
    }, pool, undefined, 3_400);

    await new Promise((resolve) => setTimeout(resolve, 20));
    assert.deepEqual(
      calls.map((c) => [c.params[4], c.params[11], c.params[12]]),
      [
        ["FIRST_TEXT_FRAME", "chrome", "tablet"],
        ["FIRST_TEXT_FRAME", "chrome_ios", "tablet"],
        ["FIRST_TEXT_FRAME", "chrome", "desktop"],
      ],
    );
  });
});
