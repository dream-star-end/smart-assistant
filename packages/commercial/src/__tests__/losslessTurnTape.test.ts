import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { gunzipSync } from "node:zlib";
import { describe, test } from "node:test";

import { LOSSLESS_TURN_TAPE_LEGACY_AGENT_ID, losslessBillingAnchorId } from "@openclaude/protocol";

import { computeGoalTokensUsed, materializeLosslessTurn, parseLosslessTurnPayload } from "../http/losslessTurnTape.js";

const TURN_KEY = "a".repeat(64);

describe("materializeLosslessTurn", () => {
  test("refresh-stable truncated reason preserves pauses and maps legacy booleans to max_tokens", () => {
    const base = {
      sessionId: "web-lossless-paused",
      agentId: "main",
      turnIndex: 1,
      status: "completed",
      turnKey: TURN_KEY,
      text: "partial answer",
      createdAt: 1_783_944_000_000,
    };
    for (const fields of [
      { truncated: true },
      { truncatedReason: "max_tokens" },
      { truncatedReason: "pause_turn" },
    ]) {
      const expected = "truncatedReason" in fields ? fields.truncatedReason : "max_tokens";
      const single = materializeLosslessTurn({ ...base, ...fields });
      assert.equal(single.records.find((r) => r.payload.role === "assistant")?.payload._truncated, expected);
      const segmented = materializeLosslessTurn({
        ...base,
        ...fields,
        assistantSegments: [
          { index: 0, text: "partial ", ts: base.createdAt },
          { index: 1, text: "answer", ts: base.createdAt + 1 },
        ],
      }).records.filter((r) => r.payload.role === "assistant");
      assert.equal(segmented[0]!.payload._truncated, undefined);
      assert.equal(segmented[1]!.payload._truncated, expected);
    }
    assert.throws(() => parseLosslessTurnPayload({ ...base, truncatedReason: "error" }), /truncatedReason is invalid/);
    assert.throws(() => parseLosslessTurnPayload({
      ...base, text: "", continuationOfTurnKey: "b".repeat(64), truncatedReason: "pause_turn",
      runtimeEvents: [{ ordinal: 1, observedAt: base.createdAt, source: "gateway", payload: { type: "system" } }],
    }), /continuation must contain only completed runtimeEvents/);
  });

  test("stamps exact client turn attribution into every immutable record and hash", () => {
    const turn = materializeLosslessTurn({
      sessionId: "web-lossless-123",
      agentId: "main",
      turnIndex: 6,
      clientMessageId: "m-user-exact_1",
      status: "completed",
      turnKey: TURN_KEY,
      text: "answer",
      thinkingText: "thought",
      createdAt: 1_783_944_000_000,
      tools: [{
        toolUseId: "tool-exact",
        blockId: "tool-exact",
        toolName: "Read",
        inputJson: { file: "x" },
        inputPreview: "x",
        output: "done",
        isError: false,
        durationMs: 1,
        ts: 1,
      }],
    });
    assert.ok(turn.records.length >= 3);
    for (const record of turn.records) {
      assert.equal(record.payload._clientMessageId, "m-user-exact_1");
      assert.equal(
        createHash("sha256").update(record.payloadBytes).digest("hex"),
        record.payloadSha256,
      );
    }
  });

  test("OCV5-367: tool rows keep the result arrival as completedAt next to the appearance ts", () => {
    const base = {
      sessionId: "web-lossless-step-time",
      agentId: "main",
      turnIndex: 8,
      clientMessageId: "m-step-time",
      status: "completed" as const,
      turnKey: TURN_KEY,
      text: "answer",
      createdAt: 1_783_944_100_000,
    };
    const tool = {
      toolName: "Write",
      inputJson: { file_path: "x" },
      inputPreview: "x",
      output: "done",
      isError: false,
      // Input streamed for 60s after the card appeared; the tool then ran 1s.
      arrivedAt: 1_783_944_002_000,
      durationMs: 1_000,
      ts: 1_783_944_063_000,
    };
    const turn = materializeLosslessTurn({
      ...base,
      tools: [
        { ...tool, toolUseId: "t-done", blockId: "t-done", completed: true },
        { ...tool, toolUseId: "t-stale", blockId: "t-stale", completed: true, ts: 1_783_944_001_000 },
      ],
    });
    const done = turn.records.find((record) => record.id.endsWith("-tool-t-done"))!;
    assert.equal(done.ts, 1_783_944_002_000);
    assert.equal(done.payload.ts, 1_783_944_002_000);
    assert.equal(done.payload.completedAt, 1_783_944_063_000);
    // A result time before the card appeared is not a result time.
    const stale = turn.records.find((record) => record.id.endsWith("-tool-t-stale"))!;
    assert.equal("completedAt" in stale.payload, false);

    const interrupted = materializeLosslessTurn({
      ...base,
      status: "crashed",
      tools: [{ ...tool, toolUseId: "t-open", blockId: "t-open", completed: false, output: "partial" }],
    });
    const open = interrupted.records.find((record) => record.id.endsWith("-tool-t-open"))!;
    assert.equal("completedAt" in open.payload, false);
  });

  test("stamps the highest shared retry counter on the terminal assistant despite runtime batching", () => {
    const turn = materializeLosslessTurn({
      sessionId: "web-lossless-retry",
      agentId: "main",
      turnIndex: 7,
      clientMessageId: "m-retry-child",
      status: "crashed",
      turnKey: TURN_KEY,
      text: "",
      errorCode: "model_capacity",
      errorDetail: "busy",
      createdAt: 1_783_944_000_000,
      runtimeEvents: [
        {
          ordinal: 1,
          observedAt: 2,
          source: "gateway",
          payload: {
            type: "retry_status",
            rootClientMessageId: "m-retry-root",
            attempt: 3,
            max: 10,
          },
        },
        {
          ordinal: 2,
          observedAt: 3,
          source: "gateway",
          payload: {
            type: "retry_status",
            rootClientMessageId: "m-retry-root",
            attempt: 6,
            max: 10,
          },
        },
      ],
    });
    const terminal = turn.records.find((record) =>
      record.payload.role === "assistant" && record.payload._errorCode === "model_capacity");
    assert.equal(terminal?.payload._automaticRetryRootClientMessageId, "m-retry-root");
    assert.equal(terminal?.payload._automaticRetryAttempt, 6);
    assert.equal(terminal?.payload._automaticRetryMax, 10);
  });

  test("rejects malformed attribution and forbids it on content-only continuations", () => {
    const base = {
      sessionId: "web-lossless-123",
      agentId: "main",
      turnIndex: 6,
      status: "completed" as const,
      turnKey: TURN_KEY,
      text: "answer",
      createdAt: 1_783_944_000_000,
    };
    assert.throws(
      () => materializeLosslessTurn({ ...base, clientMessageId: "bad id" }),
      /clientMessageId is invalid/,
    );
    assert.throws(
      () => materializeLosslessTurn({
        ...base,
        clientMessageId: "m-user-exact",
        continuationOfTurnKey: "b".repeat(64),
        text: "",
        runtimeEvents: [{ ordinal: 1, observedAt: 2, source: "ccb", payload: { type: "tail" } }],
      }),
      /continuation must contain only/,
    );
  });

  test("keeps full thinking, tool IO, assistant text and child transcript", () => {
    const thinking = "reasoning😀".repeat(20_000);
    const answer = "answer正文".repeat(20_000);
    const input = { command: "printf x".repeat(20_000) };
    const output = "stdout\n".repeat(40_000);
    const child = "child transcript".repeat(20_000);
    const turn = materializeLosslessTurn({
      sessionId: "web-lossless-123",
      agentId: "main",
      turnIndex: 7,
      status: "completed",
      turnKey: TURN_KEY,
      text: answer,
      thinkingText: thinking,
      createdAt: 1_783_944_000_000,
      tools: [{
        toolUseId: "tool-1",
        blockId: "tool-1",
        toolName: "Bash",
        inputJson: input,
        inputPreview: "preview only",
        output,
        isError: false,
        durationMs: 10,
        ts: 2,
        arrivedAt: 2,
        futureExactField: { nested: child },
      }],
      agentGroups: [{
        runId: "dlg-1",
        agentId: "reviewer",
        goal: "review all details",
        status: "ok",
        resultSummary: child,
        transcript: [{ kind: "thinking", text: child }, { kind: "text", text: child }],
        completedAt: 3,
      }],
    });

    const thinkingRecord = turn.records.find((record) => record.role === "thinking")!;
    const toolRecord = turn.records.find((record) => record.role === "tool")!;
    const groupRecord = turn.records.find((record) => record.role === "agent-group")!;
    const assistantRecord = turn.records.find((record) => record.role === "assistant")!;
    assert.equal(thinkingRecord.payload.text, thinking);
    assert.deepEqual(toolRecord.payload.inputJson, input);
    assert.equal(toolRecord.payload.output, output);
    assert.deepEqual(toolRecord.payload.futureExactField, { nested: child });
    assert.equal(groupRecord.payload._resultPreview, child);
    assert.deepEqual(groupRecord.payload.childBlocks, [
      { kind: "thinking", text: child },
      { kind: "text", text: child },
    ]);
    assert.equal(assistantRecord.payload.text, answer);
    for (const record of turn.records) {
      assert.equal(
        createHash("sha256").update(record.payloadBytes).digest("hex"),
        record.payloadSha256,
      );
    }
  });

  test("persists each card exact model-call token attribution through durable records", () => {
    const call = (callId: string, targetId: string, totalTokens: number) => ({
      callId,
      targetIds: [targetId],
      usage: { totalTokens },
    });
    const turn = materializeLosslessTurn({
      sessionId: "web-lossless-123",
      agentId: "main",
      turnIndex: 14,
      clientMessageId: "m-user-call-usage",
      status: "completed",
      turnKey: TURN_KEY,
      text: "answer",
      thinkingText: "thinking",
      createdAt: 1_783_944_000_000,
      thinkingSegments: [{
        index: 0,
        text: "thinking",
        ts: 1_783_944_000_001,
        _callUsage: call(
          "a1-ccb-1",
          "srv-web-lossless-123-main-t14-thinking-s0",
          12_345,
        ),
      }],
      tools: [{
        toolUseId: "tool-call-usage",
        blockId: "tool-call-usage",
        toolName: "Read",
        inputJson: { file: "x" },
        inputPreview: "x",
        output: "done",
        isError: false,
        durationMs: 1,
        ts: 1_783_944_000_002,
        _callUsage: call("a1-ccb-2", "tool-call-usage", 123_456),
      }],
      structuredBlocks: [{
        kind: "plan",
        blockId: "plan-call-usage",
        text: "plan",
        partial: false,
        _ocObservedAt: 1_783_944_000_003,
        _callUsage: call("a1-ccb-3", "plan-call-usage", 234_567),
      }],
      assistantSegments: [{
        index: 0,
        text: "answer",
        ts: 1_783_944_000_004,
        _callUsage: call(
          "a1-ccb-4",
          "srv-web-lossless-123-main-t14-s0",
          345_678,
        ),
      }],
    });

    const byRole = new Map(turn.records.map((record) => [record.role, record.payload]));
    assert.deepEqual(byRole.get("thinking")?._callUsage, call(
      "a1-ccb-1",
      "srv-web-lossless-123-main-t14-thinking-s0",
      12_345,
    ));
    assert.deepEqual(byRole.get("tool")?._callUsage, call(
      "a1-ccb-2",
      "tool-call-usage",
      123_456,
    ));
    assert.deepEqual(byRole.get("plan")?._callUsage, call(
      "a1-ccb-3",
      "plan-call-usage",
      234_567,
    ));
    assert.deepEqual(byRole.get("assistant")?._callUsage, call(
      "a1-ccb-4",
      "srv-web-lossless-123-main-t14-s0",
      345_678,
    ));
  });

  test("keeps every plan/goal update and materializes the final readable record without caps", () => {
    const hugeDetail = "完整结构化细节😀".repeat(20_000);
    const planUpdates = Array.from({ length: 80 }, (_, index) => ({
      kind: "plan",
      blockId: "plan-live",
      text: index === 79 ? hugeDetail : `draft-${index}`,
      explanation: index === 37 ? hugeDetail : `explain-${index}`,
      steps: [{
        step: index === 79 ? hugeDetail : `step-${index}`,
        status: index === 79 ? "completed" : "inProgress",
      }],
      partial: index !== 79,
      futureExactField: { ordinal: index, detail: index === 41 ? hugeDetail : "kept" },
      _ocObservedAt: 1_783_944_000_100 + index,
      _ocEventOrdinal: index,
    }));
    const goalUpdates = [
      {
        kind: "goal",
        blockId: "goal-live",
        platformGoalId: "11111111-1111-4111-8111-111111111111",
        objective: "first objective",
        status: "in_progress",
        tokenBudget: null,
        tokensUsed: 123,
        _ocObservedAt: 1_783_944_000_200,
        _ocEventOrdinal: 80,
      },
      {
        kind: "goal",
        blockId: "goal-live",
        platformGoalId: "11111111-1111-4111-8111-111111111111",
        objective: hugeDetail,
        status: "complete",
        tokenBudget: null,
        tokensUsed: 456,
        timeUsedSeconds: 789,
        futureExactField: { nested: hugeDetail },
        _ocObservedAt: 1_783_944_000_201,
        _ocEventOrdinal: 81,
      },
    ];

    const turn = materializeLosslessTurn({
      sessionId: "web-lossless-123",
      agentId: "main",
      turnIndex: 9,
      status: "completed",
      turnKey: TURN_KEY,
      text: "",
      createdAt: 1_783_944_000_000,
      structuredBlocks: [...planUpdates, ...goalUpdates],
    });

    const planRecord = turn.records.find((record) => record.role === "plan")!;
    const goalRecord = turn.records.find((record) => record.role === "goal")!;
    assert.equal(turn.records.filter((record) => record.role === "plan").length, 1);
    assert.equal(turn.records.filter((record) => record.role === "goal").length, 1);
    assert.equal(planRecord.payload.text, hugeDetail);
    assert.equal(planRecord.payload._partial, false);
    assert.equal((planRecord.payload._eventHistory as unknown[]).length, 80);
    assert.deepEqual((planRecord.payload._eventHistory as unknown[])[0], {
      kind: "plan",
      blockId: "plan-live",
      text: "draft-0",
      explanation: "explain-0",
      steps: [{ step: "step-0", status: "inProgress" }],
      partial: true,
      futureExactField: { ordinal: 0, detail: "kept" },
    });
    assert.equal(
      ((planRecord.payload._eventHistory as Array<Record<string, unknown>>)[41]!
        .futureExactField as Record<string, unknown>).detail,
      hugeDetail,
    );
    assert.equal(goalRecord.payload.text, hugeDetail);
    assert.equal(goalRecord.payload.blockId, "platform-goal-11111111-1111-4111-8111-111111111111");
    assert.equal(goalRecord.payload.goalStatus, "complete");
    assert.equal((goalRecord.payload._eventHistory as unknown[]).length, 2);
    assert.deepEqual((goalRecord.payload._eventHistory as unknown[])[1], {
      kind: "goal",
      blockId: "goal-live",
      platformGoalId: "11111111-1111-4111-8111-111111111111",
      objective: hugeDetail,
      status: "complete",
      tokenBudget: null,
      tokensUsed: 456,
      timeUsedSeconds: 789,
      futureExactField: { nested: hugeDetail },
    });
    assert.equal(planRecord.ts, 1_783_944_000_179);
    assert.equal(goalRecord.ts, 1_783_944_000_201);
  });

  test("rejects divergent segment aggregates instead of silently dropping either representation", () => {
    assert.throws(() => materializeLosslessTurn({
      sessionId: "web-lossless-123",
      agentId: "main",
      turnIndex: 8,
      status: "completed",
      turnKey: TURN_KEY,
      text: "complete answer",
      createdAt: 1_783_944_000_000,
      assistantSegments: [{ index: 0, text: "incomplete", ts: 1 }],
    }), /do not reconstruct/);
  });

  test("orders readable records and opaque runtime events by one global ordinal", () => {
    const rawOne = { jsonrpc: "2.0", method: "item/reasoning/textDelta", params: { delta: "raw-1" } };
    const rawFive = { type: "tool_progress", bytes: "x".repeat(20_000), future: { exact: true } };
    const turn = materializeLosslessTurn({
      sessionId: "web-lossless-123",
      agentId: "codex",
      turnIndex: 10,
      status: "completed",
      turnKey: TURN_KEY,
      text: "answer",
      thinkingText: "think",
      createdAt: 1_783_944_000_000,
      runtimeEvents: [
        { ordinal: 1, observedAt: 1_783_944_000_500, source: "codex-jsonrpc", payload: rawOne },
        { ordinal: 5, observedAt: 1_783_944_000_100, source: "ccb", payload: rawFive },
      ],
      thinkingSegments: [{ index: 0, text: "think", ts: 99, eventOrdinal: 2 }],
      structuredBlocks: [{
        kind: "goal",
        blockId: "goal-1",
        objective: "keep all",
        status: "in_progress",
        _ocObservedAt: 100,
        _ocEventOrdinal: 3,
      }],
      tools: [{
        toolUseId: "tool-1",
        blockId: "tool-1",
        toolName: "Bash",
        inputJson: { command: "true" },
        inputPreview: "true",
        output: "done",
        isError: false,
        durationMs: 1,
        ts: 101,
        arrivedAt: 101,
        eventOrdinal: 4,
      }],
      assistantSegments: [{ index: 0, text: "answer", ts: 98, eventOrdinal: 6 }],
    });

    assert.deepEqual(turn.records.map((record) => record.eventOrdinal), [1, 2, 3, 4, 5, 6]);
    assert.deepEqual(turn.records.map((record) => record.role), [
      "runtime-event",
      "thinking",
      "goal",
      "tool",
      "runtime-event",
      "assistant",
    ]);
    const runtime = turn.records.filter((record) => record.role === "runtime-event");
    assert.deepEqual(runtime[0]!.payload._runtimeEvent, rawOne);
    assert.deepEqual(runtime[1]!.payload._runtimeEvent, rawFive);
    assert.equal(runtime[1]!.payload.text, JSON.stringify(rawFive));
  });

  test("batches ordinary runtime events losslessly while leaving Bash tails directly queryable", () => {
    const previous = process.env.LOSSLESS_TURN_TAPE_RUNTIME_BATCHING;
    process.env.LOSSLESS_TURN_TAPE_RUNTIME_BATCHING = "1";
    try {
      const runtimeEvents = Array.from({ length: 9 }, (_, ordinal) => ({
        ordinal,
        observedAt: 1_783_944_000_000 + ordinal,
        source: "ccb" as const,
        payload: ordinal === 4
          ? {
              type: "system",
              subtype: "bash_output_tail",
              tool_use_id: "tool-bg",
              tail: "still directly queryable",
              total_bytes: 24,
            }
          : { type: "progress", ordinal, exact: `payload-${ordinal}` },
      }));
      const turn = materializeLosslessTurn({
        sessionId: "web-lossless-123",
        agentId: "main",
        turnIndex: 101,
        status: "completed",
        turnKey: TURN_KEY,
        text: "",
        createdAt: 1_783_944_000_000,
        runtimeEvents,
      });

      assert.equal(turn.logicalRecordCount, 9);
      assert.equal(turn.records.length, 3, "two batches plus one unbatched Bash tail");
      assert.match(turn.runtimeBatchManifestSha256!, /^[0-9a-f]{64}$/);
      const tail = turn.records.find((record) => record.payload._runtimeEvent);
      assert.equal(
        (tail!.payload._runtimeEvent as Record<string, unknown>).subtype,
        "bash_output_tail",
      );
      const reconstructed: Array<Record<string, unknown>> = [];
      for (const record of turn.records) {
        const rawBatch = record.payload._runtimeEventBatch;
        if (!rawBatch || typeof rawBatch !== "object" || Array.isArray(rawBatch)) continue;
        const batch = rawBatch as Record<string, unknown>;
        const manifest = batch.manifest as Array<Record<string, unknown>>;
        const raw = gunzipSync(Buffer.from(String(batch.data), "base64"));
        for (const entry of manifest) {
          const offset = Number(entry.offset);
          const length = Number(entry.length);
          const bytes = raw.subarray(offset, offset + length);
          assert.equal(
            createHash("sha256").update(bytes).digest("hex"),
            entry.payloadSha256,
          );
          reconstructed.push(JSON.parse(bytes.toString("utf8")) as Record<string, unknown>);
        }
      }
      assert.deepEqual(
        reconstructed.map((payload) => payload._ocEventOrdinal),
        [0, 1, 2, 3, 5, 6, 7, 8],
      );
      assert.deepEqual(
        reconstructed.map((payload) => payload._runtimeEvent),
        runtimeEvents.filter((event) => event.ordinal !== 4).map((event) => event.payload),
      );
      const replay = materializeLosslessTurn({
        sessionId: "web-lossless-123",
        agentId: "main",
        turnIndex: 101,
        status: "completed",
        turnKey: TURN_KEY,
        text: "",
        createdAt: 1_783_944_000_000,
        runtimeEvents,
      });
      assert.deepEqual(
        replay.records.map((record) => ({
          id: record.id,
          payloadSha256: record.payloadSha256,
          payloadBytes: record.payloadBytes,
        })),
        turn.records.map((record) => ({
          id: record.id,
          payloadSha256: record.payloadSha256,
          payloadBytes: record.payloadBytes,
        })),
        "ACK-loss replay must reproduce byte-identical physical batch records",
      );
    } finally {
      if (previous === undefined) Reflect.deleteProperty(process.env, "LOSSLESS_TURN_TAPE_RUNTIME_BATCHING");
      else process.env.LOSSLESS_TURN_TAPE_RUNTIME_BATCHING = previous;
    }
  });

  test("runtime batching is default-off and requires an explicit safe-rollout opt-in", () => {
    const previous = process.env.LOSSLESS_TURN_TAPE_RUNTIME_BATCHING;
    Reflect.deleteProperty(process.env, "LOSSLESS_TURN_TAPE_RUNTIME_BATCHING");
    try {
      const turn = materializeLosslessTurn({
        sessionId: "web-lossless-123",
        agentId: "main",
        turnIndex: 102,
        status: "completed",
        turnKey: TURN_KEY,
        text: "",
        createdAt: 1_783_944_000_000,
        runtimeEvents: Array.from({ length: 4 }, (_, ordinal) => ({
          ordinal,
          observedAt: 1_783_944_000_000 + ordinal,
          source: "gateway" as const,
          payload: { ordinal },
        })),
      });
      assert.equal(turn.records.length, 4);
      assert.equal(turn.logicalRecordCount, 4);
      assert.equal(turn.runtimeBatchManifestSha256, undefined);
    } finally {
      if (previous === undefined) Reflect.deleteProperty(process.env, "LOSSLESS_TURN_TAPE_RUNTIME_BATCHING");
      else process.env.LOSSLESS_TURN_TAPE_RUNTIME_BATCHING = previous;
    }
  });

  test("a 50k-event turn keeps every logical event while bounding physical records", () => {
    const runtimeEvents = Array.from({ length: 50_000 }, (_, ordinal) => ({
      ordinal,
      observedAt: 1_783_944_020_000 + ordinal,
      source: "ccb" as const,
      payload: { type: "progress", ordinal, exact: `payload-${ordinal}` },
    }));
    const turn = materializeLosslessTurn({
      sessionId: "web-lossless-50k",
      agentId: "main",
      turnIndex: 103,
      status: "completed",
      turnKey: TURN_KEY,
      text: "the exact visible answer",
      createdAt: 1_783_944_020_000,
      runtimeEvents,
    }, { runtimeBatching: true });

    assert.equal(turn.logicalRecordCount, 50_001);
    assert.ok(turn.records.length <= Math.ceil(runtimeEvents.length / 128) + 1);
    assert.equal(
      turn.records
        .map((record) => record.payload._runtimeEventBatch)
        .filter((batch): batch is Record<string, unknown> =>
          !!batch && typeof batch === "object" && !Array.isArray(batch))
        .reduce((sum, batch) => sum + Number(batch.logicalCount), 0),
      50_000,
    );
    assert.equal(turn.records.at(-1)?.payload.text, "the exact visible answer");
    assert.match(turn.runtimeBatchManifestSha256!, /^[0-9a-f]{64}$/);
  });

  test("materializes an uncapped visible assistant row for an error-only paid turn", () => {
    const detail = "provider exact error detail\n".repeat(20_000);
    const turn = materializeLosslessTurn({
      sessionId: "web-lossless-123",
      agentId: "main",
      turnIndex: 11,
      status: "crashed",
      turnKey: TURN_KEY,
      text: "",
      errorCode: "RUNNER_CRASHED",
      errorDetail: detail,
      createdAt: 1_783_944_000_000,
      runtimeEvents: [{
        ordinal: 0,
        observedAt: 1_783_944_000_000,
        source: "gateway",
        payload: { type: "terminal_error", detail },
      }],
    });
    const assistant = turn.records.find((record) => record.role === "assistant")!;
    assert.equal(assistant.payload.text, detail);
    assert.equal(assistant.payload._errorDetail, detail);
    assert.equal(assistant.payload._isError, true);
    assert.equal(turn.billingAnchorId, assistant.id);
  });

  test("upgraded pre-agentId tapes reuse the historical v1 record namespace", () => {
    const turn = materializeLosslessTurn({
      sessionId: "web-lossless-123",
      agentId: LOSSLESS_TURN_TAPE_LEGACY_AGENT_ID,
      turnIndex: 12,
      status: "completed",
      turnKey: TURN_KEY,
      text: "legacy reply",
      thinkingText: "legacy thinking",
      createdAt: 1_783_944_000_000,
      tools: [{
        toolUseId: "tool-legacy",
        blockId: "tool-legacy",
        toolName: "Read",
        inputJson: { file: "legacy" },
        inputPreview: "legacy",
        output: "legacy output",
        isError: false,
        durationMs: 1,
        ts: 1,
      }],
    });
    assert.deepEqual(turn.records.map((record) => record.id), [
      "srv-web-lossless-123-t12-thinking",
      "srv-web-lossless-123-t12-tool-tool-legacy",
      "srv-web-lossless-123-t12",
    ]);
    assert.ok(turn.records.every((record) => !record.id.includes(LOSSLESS_TURN_TAPE_LEGACY_AGENT_ID)));
  });

  test("materializes post-terminal runtime continuations without inventing visible text", () => {
    const continuationOfTurnKey = "b".repeat(64);
    const rawTail = {
      type: "system",
      subtype: "bash_output_tail",
      tool_use_id: "tool-bg",
      tail: "late complete stdout",
      total_bytes: 20,
      truncated_head: false,
      futureExactField: { keep: true },
    };
    const turn = materializeLosslessTurn({
      sessionId: "web-lossless-123",
      agentId: "tail_deadbeef",
      turnIndex: 13,
      status: "completed",
      turnKey: TURN_KEY,
      continuationOfTurnKey,
      text: "",
      createdAt: 1_783_944_000_000,
      runtimeEvents: [{
        ordinal: 99,
        observedAt: 1_783_944_000_000,
        source: "ccb",
        payload: rawTail,
      }],
    });
    assert.equal(turn.records.length, 1);
    assert.equal(turn.records[0]!.role, "runtime-event");
    assert.deepEqual(turn.records[0]!.payload._runtimeEvent, rawTail);
    assert.equal(turn.records[0]!.payload._continuationOfTurnKey, continuationOfTurnKey);
    assert.equal(turn.engineBillings.length, 0);
  });

  test("retains and validates root plus every delegate engine billing frame", () => {
    const sessionId = "web-lossless-123";
    const rootBilling = {
      requestId: "1".repeat(32),
      turnKey: TURN_KEY,
      engineSessionId: `oceng-${"2".repeat(48)}`,
      status: "success" as const,
      durationMs: 5,
      usage: { input_tokens: 10, output_tokens: 4, reasoning_output_tokens: 3 },
      rateLimits: { util5h: 12.5, reset5h: "2026-07-14T00:00:00.000Z" },
    };
    const delegateBilling = {
      requestId: "3".repeat(32),
      turnKey: "4".repeat(64),
      parentTurnKey: TURN_KEY,
      parentSessionId: sessionId,
      delegateAgentId: "reviewer",
      engineSessionId: `oceng-${"5".repeat(48)}`,
      status: "error" as const,
      durationMs: 9,
      usage: { input_tokens: 8, output_tokens: 2 },
      errorReason: "exact delegate failure",
    };
    const turn = materializeLosslessTurn({
      sessionId,
      agentId: "codex",
      turnIndex: 14,
      status: "completed",
      turnKey: TURN_KEY,
      requestId: rootBilling.requestId,
      text: "paid answer",
      createdAt: 1_783_944_000_000,
      engineBilling: rootBilling,
      agentGroups: [{
        runId: "dlg-billing",
        agentId: "reviewer",
        goal: "review",
        status: "failed",
        completedAt: 1_783_944_000_001,
        engineBillings: [delegateBilling],
      }],
    });
    const sanitizedDelegateBilling = {
      requestId: delegateBilling.requestId,
      turnKey: delegateBilling.turnKey,
      parentTurnKey: delegateBilling.parentTurnKey,
      parentSessionId: delegateBilling.parentSessionId,
      delegateAgentId: delegateBilling.delegateAgentId,
      engineSessionId: delegateBilling.engineSessionId,
      status: delegateBilling.status,
      durationMs: delegateBilling.durationMs,
      usage: delegateBilling.usage,
      terminalCode: "CODEX_ERROR",
    };
    assert.deepEqual(turn.engineBillings, [rootBilling, sanitizedDelegateBilling]);
    const group = turn.records.find((record) => record.role === "agent-group")!;
    assert.deepEqual(group.payload.engineBillings, [sanitizedDelegateBilling]);
    assert.equal(JSON.stringify(turn).includes("exact delegate failure"), false);
    assert.equal(JSON.stringify(turn).includes("errorReason"), false);
    assert.throws(() => materializeLosslessTurn({
      sessionId,
      agentId: "codex",
      turnIndex: 15,
      status: "completed",
      turnKey: TURN_KEY,
      requestId: "6".repeat(32),
      text: "must reject mismatched billing",
      createdAt: 1_783_944_000_000,
      engineBilling: rootBilling,
    }), /does not match requestId/);
  });

  test("OCV5-189 keeps a background delegate card whose billing points at an earlier turn of the same session", () => {
    // Real shape from session webmts0diug8rfqdp turn 3 (2026-09-08): the auditor
    // admitted during turn 2 finished while the `dlgcb-*` continuation turn 3
    // was active, so its team card drained into turn 3's tape carrying turn 2's
    // parentTurnKey. Materialization must accept it; only the session boundary
    // and the 64-hex shape stay strict.
    const sessionId = "webmts0diug8rfqdp";
    const previousTurnKey = "2".repeat(64);
    const currentTurnKey = "6".repeat(64);
    const crossTurnBilling = {
      requestId: "56ed9556ee7b302a595efdd95b227c5f",
      turnKey: "1".repeat(64),
      parentTurnKey: previousTurnKey,
      parentSessionId: sessionId,
      delegateAgentId: "auditor",
      engineSessionId: `oceng-${"a".repeat(48)}`,
      status: "success" as const,
      durationMs: 1200,
      usage: { input_tokens: 223518, output_tokens: 3135, cache_read_input_tokens: 634752 },
    };
    const sameTurnBilling = {
      ...crossTurnBilling,
      requestId: "ce123a3b2922ed2393ce7728e17540f0",
      turnKey: "9".repeat(64),
      parentTurnKey: currentTurnKey,
      engineSessionId: `oceng-${"b".repeat(48)}`,
    };
    const base = {
      sessionId,
      agentId: "main",
      turnIndex: 3,
      clientMessageId: "dlgcb-dlgjob-mts1x4i2-085aeadc6c20-1",
      status: "completed" as const,
      turnKey: currentTurnKey,
      requestId: "818701759fb7fa7731170135d41352de",
      text: "根因已修复并合入，211 项定向测试通过。",
      createdAt: 1_788_837_723_365,
      engineBilling: {
        requestId: "818701759fb7fa7731170135d41352de",
        turnKey: currentTurnKey,
        engineSessionId: `oceng-${"c".repeat(48)}`,
        status: "success" as const,
        durationMs: 2_814_087,
        usage: { input_tokens: 859261, output_tokens: 48810, cache_read_input_tokens: 8314752 },
      },
    };
    const turn = materializeLosslessTurn({
      ...base,
      agentGroups: [
        {
          runId: "dlg-mts1q3a2-939dd8d9",
          agentId: "auditor",
          goal: "OCV5-187 方案审",
          status: "ok",
          completedAt: 1_788_834_542_000,
          engineBillings: [crossTurnBilling],
        },
        {
          runId: "dlg-mts2f9xf-54267afc",
          agentId: "auditor",
          goal: "OCV5-187 diff 审",
          status: "ok",
          completedAt: 1_788_835_753_000,
          engineBillings: [sameTurnBilling],
        },
      ],
    });
    // Cross-turn billing survives byte-for-byte: settlement attributes cost by
    // the billing's own parentTurnKey, so the earlier turn is still credited.
    const materializedCrossTurn = turn.engineBillings[1];
    assert.equal(materializedCrossTurn?.parentTurnKey, previousTurnKey);
    assert.deepEqual(turn.engineBillings, [base.engineBilling, crossTurnBilling, sameTurnBilling]);
    const groups = turn.records.filter((record) => record.role === "agent-group");
    assert.equal(groups.length, 2);
    assert.deepEqual(groups[0]!.payload.engineBillings, [crossTurnBilling]);

    // The session boundary is still a hard rejection.
    assert.throws(() => materializeLosslessTurn({
      ...base,
      agentGroups: [{
        runId: "dlg-foreign",
        agentId: "auditor",
        goal: "x",
        status: "ok",
        completedAt: 1,
        engineBillings: [{ ...crossTurnBilling, parentSessionId: "webmt-some-other-session" }],
      }],
    }), /agentGroups\[0\]\.engineBillings\[0\] parent locator is invalid/);
    // A delegate billing without any parent turn locator is still rejected.
    const { parentTurnKey: _dropped, ...orphanBilling } = crossTurnBilling;
    void _dropped;
    assert.throws(() => materializeLosslessTurn({
      ...base,
      agentGroups: [{
        runId: "dlg-orphan",
        agentId: "auditor",
        goal: "x",
        status: "ok",
        completedAt: 1,
        engineBillings: [orphanBilling],
      }],
    }), /agentGroups\[0\]\.engineBillings\[0\] parent locator is invalid/);
  });

  test("retains the cursor engine discriminator and rejects unknown engines", () => {
    const sessionId = "web-lossless-cursor";
    const cursorBilling = {
      requestId: "7".repeat(32),
      engine: "cursor" as const,
      turnKey: TURN_KEY,
      engineSessionId: `oceng-${"8".repeat(48)}`,
      status: "success" as const,
      durationMs: 42,
      usage: { input_tokens: 1129142, output_tokens: 10524, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 },
    };
    const base = {
      sessionId,
      agentId: "main",
      turnIndex: 1,
      status: "completed" as const,
      turnKey: TURN_KEY,
      requestId: cursorBilling.requestId,
      text: "cursor answer",
      createdAt: 1_788_327_689_956,
    };
    const turn = materializeLosslessTurn({ ...base, engineBilling: cursorBilling });
    assert.deepEqual(turn.engineBillings, [cursorBilling]);
    assert.equal(turn.engineBillings[0]!.engine, "cursor");
    assert.throws(
      () => materializeLosslessTurn({ ...base, engineBilling: { ...cursorBilling, engine: "ccb" } }),
      /engine is invalid/,
    );
  });

  test("sums root plus mixed nested delegate goal usage exactly once", () => {
    const turn = materializeLosslessTurn({
      sessionId: "web-lossless-123",
      agentId: "main",
      turnIndex: 16,
      status: "completed",
      turnKey: TURN_KEY,
      text: "done",
      createdAt: 1_783_944_000_000,
      goalId: "11111111-1111-4111-8111-111111111111",
      goalStateRevision: 4,
      usage: {
        inputTokens: 10,
        outputTokens: 5,
        cacheReadTokens: 2,
        cacheCreationTokens: 1,
        totalTokens: 999,
      },
      agentGroups: [{
        runId: "dlg-root",
        agentId: "worker",
        goal: "work",
        status: "ok",
        completedAt: 1_783_944_000_001,
        goalUsageRecords: [
          { runId: "dlg-root", agentId: "worker", engine: "ccb", inputTokens: 7, outputTokens: 3, cacheReadTokens: 1, cacheCreationTokens: 0 },
          { runId: "dlg-child", agentId: "reviewer", engine: "codex", inputTokens: 4, outputTokens: 2, cacheReadTokens: 0, cacheCreationTokens: 1 },
        ],
      }],
    });
    // totalTokens is the display authority and may include extra engine
    // categories; goal accounting remains the established disjoint component
    // sum and must not double-count it.
    assert.equal(computeGoalTokensUsed(turn.payload), 36);
    assert.equal(turn.payload.usage?.totalTokens, 999);
    const duplicate = structuredClone(turn.payload);
    (duplicate.agentGroups![0]!.goalUsageRecords as Array<Record<string, unknown>>).push(
      structuredClone((duplicate.agentGroups![0]!.goalUsageRecords as Array<Record<string, unknown>>)[0]!),
    );
    assert.throws(() => computeGoalTokensUsed(duplicate), /duplicate goal usage runId/);
  });

  test("goal usage validator accepts zcode and rejects an unknown engine", () => {
    const turn = materializeLosslessTurn({
      sessionId: "sess_zcode_tape_01",
      agentId: "worker",
      turnIndex: 1,
      status: "completed",
      turnKey: TURN_KEY,
      text: "done",
      createdAt: 1_783_944_000_000,
      goalId: "11111111-1111-4111-8111-111111111111",
      goalStateRevision: 4,
      usage: { inputTokens: 1, outputTokens: 1, cacheReadTokens: 0, cacheCreationTokens: 0 },
      agentGroups: [{
        runId: "dlg-zcode",
        agentId: "worker",
        goal: "work",
        status: "ok",
        completedAt: 1_783_944_000_001,
        goalUsageRecords: [
          { runId: "dlg-zcode", agentId: "worker", engine: "zcode", inputTokens: 2, outputTokens: 3, cacheReadTokens: 0, cacheCreationTokens: 0 },
        ],
      }],
    });
    assert.equal(computeGoalTokensUsed(turn.payload), 7);
    const bad = structuredClone(turn.payload);
    (bad.agentGroups![0]!.goalUsageRecords as Array<Record<string, unknown>>)[0]!.engine = "nope";
    assert.throws(() => parseLosslessTurnPayload(bad), /engine is invalid/);
  });

  test("Agent 403 tool_result becomes a completed role=tool row with the error body", () => {
    const errorBody =
      'Failed to authenticate. API Error: 403 {"error":{"code":"MODEL_NOT_AVAILABLE"}}';
    const turn = materializeLosslessTurn({
      sessionId: "webmtbs84bpm104yg",
      agentId: "main",
      turnIndex: 6,
      clientMessageId: "cron-origin-cmid_1",
      status: "completed",
      turnKey: TURN_KEY,
      text: "fallback",
      createdAt: 1_783_944_000_000,
      tools: [{
        toolUseId: "call_6cb99a5601424ec7ac79c8ab",
        blockId: "call_6cb99a5601424ec7ac79c8ab",
        toolName: "Agent",
        inputJson: { description: "Call Grok native image_gen test", model: "haiku" },
        inputPreview: "Call Grok native image_gen test",
        output: errorBody,
        isError: true,
        durationMs: 12,
        ts: 1,
      }],
    });
    const tool = turn.records.find((record) => record.role === "tool");
    assert.ok(tool);
    assert.equal(tool!.payload.toolName, "Agent");
    assert.equal(tool!.payload.output, errorBody);
    assert.equal(tool!.payload.text, errorBody);
    assert.equal(tool!.payload.error, true);
    assert.equal(tool!.payload.partial, undefined);
    assert.equal(tool!.payload._completed, true);
  });

  test("interrupted partial bytes stay incomplete — never inferred from output length", () => {
    const turn = materializeLosslessTurn({
      sessionId: "webmtbs84bpm104yg",
      agentId: "main",
      turnIndex: 6,
      status: "interrupted",
      turnKey: TURN_KEY,
      text: "fallback",
      createdAt: 1_783_944_000_000,
      tools: [{
        toolUseId: "call_partial",
        blockId: "call_partial",
        toolName: "Bash",
        inputJson: { command: "curl" },
        inputPreview: "curl",
        output: "partial bytes",
        completed: false,
        isError: false,
        durationMs: 4,
        ts: 1,
      }],
    });
    const tool = turn.records.find((record) => record.role === "tool");
    assert.ok(tool);
    assert.equal(tool!.payload.output, "partial bytes");
    assert.equal(tool!.payload._completed, false);
    assert.equal(tool!.payload.partial, true);
  });

  test("completed turns drop empty partial Agent snapshots instead of freezing them", () => {
    const turn = materializeLosslessTurn({
      sessionId: "webmtbs84bpm104yg",
      agentId: "main",
      turnIndex: 6,
      status: "completed",
      turnKey: TURN_KEY,
      text: "fallback",
      createdAt: 1_783_944_000_000,
      tools: [{
        toolUseId: "call_6cb99a5601424ec7ac79c8ab",
        blockId: "call_6cb99a5601424ec7ac79c8ab",
        toolName: "Agent",
        inputJson: { description: "Call Grok native image_gen test" },
        inputPreview: "Call Grok native image_gen test",
        output: "",
        completed: false,
        isError: false,
        durationMs: 0,
        ts: 1,
      }],
    });
    assert.equal(turn.records.filter((record) => record.role === "tool").length, 0);
  });
});

describe("losslessBillingAnchorId vs materializeLosslessTurn", () => {
  test("matches losslessBillingAnchorId for mixed tool/runtime shapes", () => {
    const cases: Array<Record<string, unknown>> = [
      {
        sessionId: "web-lossless-123",
        agentId: "main",
        turnIndex: 21,
        status: "completed",
        turnKey: "a".repeat(64),
        text: "hello",
        createdAt: 1_700_000_000_000,
      },
      {
        sessionId: "web-lossless-123",
        agentId: "main",
        turnIndex: 22,
        status: "completed",
        turnKey: "b".repeat(64),
        text: "",
        createdAt: 1_700_000_000_000,
        tools: [{ blockId: "t1", toolName: "Bash", inputJson: { command: "true" }, output: "ok", completed: true }],
      },
      {
        sessionId: "web-lossless-123",
        agentId: "main",
        turnIndex: 23,
        status: "completed",
        turnKey: "c".repeat(64),
        text: "",
        createdAt: 1_700_000_000_000,
        runtimeEvents: [{ ordinal: 3, observedAt: 1_700_000_000_000, source: "gateway", payload: { type: "x" } }],
      },
      {
        sessionId: "web-lossless-123",
        agentId: "main",
        turnIndex: 24,
        status: "completed",
        turnKey: "d".repeat(64),
        text: "",
        createdAt: 1_700_000_000_000,
        tools: [{ blockId: "t1", toolName: "Bash", inputJson: { command: "true" }, output: "ok", completed: true }],
        runtimeEvents: [{ ordinal: 1, observedAt: 1_700_000_000_000, source: "gateway", payload: { type: "x" } }],
      },
    ];
    for (const payload of cases) {
      const turn = materializeLosslessTurn(payload);
      const expected = losslessBillingAnchorId({
        sessionId: String(payload.sessionId),
        agentId: String(payload.agentId),
        turnIndex: Number(payload.turnIndex),
        text: typeof payload.text === "string" ? payload.text : "",
        tools: payload.tools as Array<{ blockId: string }> | undefined,
        runtimeEvents: payload.runtimeEvents as Array<{ ordinal: number }> | undefined,
      });
      assert.equal(turn.billingAnchorId, expected, `turnIndex=${payload.turnIndex}`);
    }
  });
});

// ── OCV5-180 B1 — restricted agent-group continuation (late delegate card) ──

describe("OCV5-180 B1: agent-group continuation tapes", () => {
  const OWNER_TURN_KEY = "b".repeat(64);
  const baseContinuation = {
    sessionId: "web-lossless-late",
    agentId: "late_0123456789abcdef01234567",
    turnIndex: 6,
    status: "completed" as const,
    turnKey: "c".repeat(64),
    continuationOfTurnKey: OWNER_TURN_KEY,
    text: "",
    createdAt: 1_783_945_000_000,
  };
  const ownerBilling = (over: Record<string, unknown> = {}) => ({
    requestId: "d".repeat(32),
    engineSessionId: `oceng-${"e".repeat(48)}`,
    status: "success",
    durationMs: 42,
    turnKey: OWNER_TURN_KEY,
    parentTurnKey: OWNER_TURN_KEY,
    parentSessionId: "web-lossless-late",
    delegateAgentId: "coding-assistant",
    usage: { input_tokens: 3, output_tokens: 4 },
    ...over,
  });

  test("accepts a late delegate group whose billings point at the owner turn", () => {
    const turn = materializeLosslessTurn({
      ...baseContinuation,
      agentGroups: [{
        runId: "dlg-late-1",
        agentId: "coding-assistant",
        goal: "晚到子任务",
        status: "ok",
        completedAt: 1_783_945_000_001,
        engineBillings: [ownerBilling()],
      }],
    });
    const card = turn.records.find((r) => r.payload.role === "agent-group");
    assert.ok(card, "agent-group card materializes from a continuation tape");
    assert.equal(card!.payload._delegateRunId, "dlg-late-1");
    assert.equal(card!.payload.status, "completed");
    assert.equal(card!.payload._continuationOfTurnKey, OWNER_TURN_KEY);
    // no assistant text is invented for the continuation
    assert.equal(turn.records.some((r) => r.payload.role === "assistant"), false);
  });

  test("rejects billing whose parentTurnKey is the continuation’s own key, not the owner", () => {
    assert.throws(
      () => parseLosslessTurnPayload({
        ...baseContinuation,
        agentGroups: [{
          runId: "dlg-late-2",
          agentId: "coding-assistant",
          goal: "x",
          status: "ok",
          completedAt: 1,
          engineBillings: [ownerBilling({ parentTurnKey: baseContinuation.turnKey })],
        }],
      }),
      /parent locator is invalid/,
    );
  });

  test("rejects continuation billing whose parentTurnKey is a third turn", () => {
    assert.throws(() => parseLosslessTurnPayload({
      ...baseContinuation,
      agentGroups: [{
        runId: "dlg-late-third",
        agentId: "coding-assistant",
        goal: "x",
        status: "ok",
        completedAt: 1,
        engineBillings: [ownerBilling({ parentTurnKey: "f".repeat(64) })],
      }],
    }), /parent locator is invalid/);
  });

  test("same-session root compatibility preserves earlier-turn billing without a root billing", () => {
    const billing = ownerBilling();
    const root = {
      sessionId: baseContinuation.sessionId,
      agentId: "main",
      turnIndex: 7,
      status: "completed",
      turnKey: baseContinuation.turnKey,
      text: "next turn",
      createdAt: baseContinuation.createdAt,
      agentGroups: [{
        runId: "dlg-root-previous",
        agentId: "coding-assistant",
        goal: "x",
        status: "ok",
        completedAt: 1,
        engineBillings: [billing],
      }],
    };
    assert.notEqual(billing.parentTurnKey, root.turnKey);
    assert.equal(billing.parentSessionId, root.sessionId);
    const turn = materializeLosslessTurn(root);
    assert.deepEqual(turn.engineBillings, [billing]);
    const record = turn.records.find((r) => r.role === "agent-group");
    assert.ok(record);
    assert.deepEqual(record.payload.engineBillings, [billing]);
    assert.equal(turn.payload.continuationOfTurnKey, undefined);
  });

  test("root and continuation reject missing session, missing parent and malformed parent locators", () => {
    for (const continuation of [false, true]) {
      for (const invalid of [
        { parentSessionId: undefined },
        { parentTurnKey: undefined },
        { parentTurnKey: "not-a-turn-key" },
      ]) {
        assert.throws(() => parseLosslessTurnPayload({
          ...baseContinuation,
          ...(continuation ? {} : { agentId: "main", continuationOfTurnKey: undefined, text: "root" }),
          agentGroups: [{
            runId: "dlg-invalid-locator",
            agentId: "coding-assistant",
            goal: "x",
            status: "ok",
            completedAt: 1,
            engineBillings: [ownerBilling(invalid)],
          }],
        }), /parent locator is invalid|parentTurnKey is invalid/);
      }
    }
  });

  test("rejects cross-session billing locator", () => {
    assert.throws(
      () => parseLosslessTurnPayload({
        ...baseContinuation,
        agentGroups: [{
          runId: "dlg-late-3",
          agentId: "coding-assistant",
          goal: "x",
          status: "ok",
          completedAt: 1,
          engineBillings: [ownerBilling({ parentSessionId: "other-session" })],
        }],
      }),
      /parent locator is invalid/,
    );
  });

  test("rejects runtimeEvents mixed into an agent-group continuation", () => {
    assert.throws(
      () => parseLosslessTurnPayload({
        ...baseContinuation,
        agentGroups: [{
          runId: "dlg-late-4",
          agentId: "coding-assistant",
          goal: "x",
          status: "ok",
          completedAt: 1,
        }],
        runtimeEvents: [{ ordinal: 1, observedAt: 2, source: "ccb", payload: { type: "tail" } }],
      }),
      /agent-group continuation must contain only completed agentGroups/,
    );
  });

  test("rejects empty agentGroups, text, requestId and duplicate requestId on the branch", () => {
    assert.throws(
      () => parseLosslessTurnPayload({ ...baseContinuation, agentGroups: [] }),
      /agent-group continuation must contain only completed agentGroups/,
    );
    assert.throws(
      () => parseLosslessTurnPayload({
        ...baseContinuation,
        text: "late text",
        agentGroups: [{
          runId: "dlg-late-5",
          agentId: "coding-assistant",
          goal: "x",
          status: "ok",
          completedAt: 1,
        }],
      }),
      /agent-group continuation must contain only completed agentGroups/,
    );
    assert.throws(
      () => parseLosslessTurnPayload({
        ...baseContinuation,
        requestId: "a".repeat(32),
        agentGroups: [{
          runId: "dlg-late-6",
          agentId: "coding-assistant",
          goal: "x",
          status: "ok",
          completedAt: 1,
        }],
      }),
      /agent-group continuation must contain only completed agentGroups/,
    );
    assert.throws(
      () => parseLosslessTurnPayload({
        ...baseContinuation,
        agentGroups: [
          {
            runId: "dlg-late-7",
            agentId: "coding-assistant",
            goal: "x",
            status: "ok",
            completedAt: 1,
            engineBillings: [ownerBilling(), ownerBilling()],
          },
        ],
      }),
      /duplicate engine billing requestId/,
    );
  });

  test("root tape rejects a delegate billing from another session", () => {
    assert.throws(
      () => parseLosslessTurnPayload({
        sessionId: "web-lossless-root",
        agentId: "main",
        turnIndex: 2,
        status: "completed",
        turnKey: TURN_KEY,
        text: "answer",
        createdAt: 1_783_946_000_000,
        agentGroups: [{
          runId: "dlg-root-x",
          agentId: "coding-assistant",
          goal: "x",
          status: "ok",
          completedAt: 1,
          engineBillings: [ownerBilling()],
        }],
      }),
      /parent locator is invalid/,
    );
  });

  test("root tape with a duplicated group requestId is rejected; a single group passes", () => {
    const billed = {
      runId: "dlg-root-dup",
      agentId: "coding-assistant",
      goal: "root group",
      status: "ok" as const,
      completedAt: 1_783_945_000_001,
      engineBillings: [ownerBilling({ parentTurnKey: OWNER_TURN_KEY, turnKey: OWNER_TURN_KEY })],
    };
    const root = {
      sessionId: "web-lossless-late",
      agentId: "main",
      turnIndex: 1,
      status: "completed" as const,
      turnKey: OWNER_TURN_KEY,
      text: "root answer",
      createdAt: 1_783_945_000_000,
    };
    materializeLosslessTurn({ ...root, agentGroups: [billed] });
    assert.throws(
      () => materializeLosslessTurn({ ...root, agentGroups: [billed, billed] }),
      /duplicate engine billing requestId/,
    );
  });

  test("old writer compat: runtimeEvents-only continuation still parses (no agentGroups)", () => {
    const payload = parseLosslessTurnPayload({
      ...baseContinuation,
      runtimeEvents: [{ ordinal: 1, observedAt: 2, source: "ccb", payload: { type: "tail" } }],
    });
    assert.equal(payload.continuationOfTurnKey, OWNER_TURN_KEY);
    assert.equal(payload.agentGroups, undefined);
  });
});

describe("OCV5-1170 crashed segmented turns with trailing work", () => {
  test("appends a standalone trailing error record when >100 thinking/tool events follow the last assistantSegment", () => {
    const t0 = 1_783_946_000_000;
    const stepPairs = 65;
    const thinkingSegments = Array.from({ length: stepPairs }, (_, idx) => ({
      index: idx,
      text: `step-${idx}-thinking`,
      ts: t0 + 2_000 + idx * 2_000,
      eventOrdinal: 2 + idx * 2,
    }));
    const tools = Array.from({ length: stepPairs }, (_, idx) => ({
      toolUseId: `tool-${idx}`,
      blockId: `tool-${idx}`,
      toolName: "Bash",
      inputJson: { command: `echo ${idx}` },
      inputPreview: `echo ${idx}`,
      output: idx === stepPairs - 1 ? "partial" : `ok-${idx}`,
      completed: idx !== stepPairs - 1,
      isError: false,
      durationMs: 500,
      arrivedAt: t0 + 2_500 + idx * 2_000,
      ts: t0 + 3_000 + idx * 2_000,
      eventOrdinal: 3 + idx * 2,
    }));

    for (const runtimeBatching of [false, true]) {
      const turn = materializeLosslessTurn({
        sessionId: "web-ocv5-1170-long",
        agentId: "main",
        turnIndex: 3,
        clientMessageId: "m-ocv5-1170-u1",
        status: "crashed",
        turnKey: TURN_KEY,
        text: "先汇报阶段结论，随后继续执行工具链。",
        thinkingText: thinkingSegments.map((s) => s.text).join(""),
        createdAt: t0 + 200_000,
        usage: { inputTokens: 100, outputTokens: 50 },
        errorCode: "ENGINE_ERROR",
        errorDetail: "stream closed after 130 trailing steps",
        assistantSegments: [{
          index: 0,
          text: "先汇报阶段结论，随后继续执行工具链。",
          ts: t0 + 1_000,
          eventOrdinal: 1,
        }],
        thinkingSegments,
        tools,
        runtimeEvents: [
          {
            ordinal: 0,
            observedAt: t0 + 500,
            source: "gateway",
            payload: {
              type: "retry_status",
              rootClientMessageId: "m-ocv5-1170-root",
              attempt: 2,
              max: 10,
            },
          },
          ...Array.from({ length: 5 }, (_, idx) => ({
            ordinal: 200 + idx,
            observedAt: t0 + 190_000 + idx,
            source: "ccb" as const,
            payload: { type: "progress", step: idx },
          })),
        ],
      }, { runtimeBatching });

      // Canonical billing anchor remains the last assistantSegment.
      assert.equal(turn.billingAnchorId, "srv-web-ocv5-1170-long-main-t3-s0");
      const earlySegment = turn.records.find(
        (rec) => rec.id === "srv-web-ocv5-1170-long-main-t3-s0",
      );
      assert.ok(earlySegment, "early assistantSegment stays materialized");
      assert.equal(earlySegment.payload.text, "先汇报阶段结论，随后继续执行工具链。");
      assert.equal(earlySegment.payload._errorCode, undefined, "early segment must not carry terminal _errorCode");
      assert.equal(earlySegment.payload._errorDetail, undefined, "early segment must not carry terminal _errorDetail");
      assert.equal(earlySegment.payload._isError, undefined);
      assert.deepEqual(earlySegment.payload.usage, { inputTokens: 100, outputTokens: 50 });

      // Standalone terminal error record is at the physical tail so the latest-100 timeline page hits it.
      const tail = turn.records.at(-1)!;
      assert.equal(tail.id, "srv-web-ocv5-1170-long-main-t3");
      assert.equal(tail.role, "assistant");
      assert.equal(tail.payload.text, "");
      assert.equal(tail.payload._isError, true);
      assert.equal(tail.payload._errorCode, "ENGINE_ERROR");
      assert.equal(tail.payload._errorDetail, "stream closed after 130 trailing steps");
      assert.equal(tail.payload._clientMessageId, "m-ocv5-1170-u1");
      assert.equal(tail.payload._automaticRetryRootClientMessageId, "m-ocv5-1170-root");
      assert.equal(tail.payload._automaticRetryAttempt, 2);

      const visibleRecords = turn.records.filter((rec) => rec.role !== "runtime-event");
      assert.ok(visibleRecords.length > 100);
      const firstPage100 = visibleRecords.slice(-100);
      const pageErrors = firstPage100.filter((rec) => Boolean(rec.payload._errorCode));
      assert.equal(pageErrors.length, 1, "initial 100-row page must include exactly one terminal error card");
      assert.equal(pageErrors[0]!.id, tail.id);

      const allErroredAssistants = turn.records.filter(
        (rec) => rec.role === "assistant" && Boolean(rec.payload._errorCode),
      );
      assert.equal(allErroredAssistants.length, 1, "full tape must never produce duplicate red cards");
    }
  });

  test("preserves single-card behavior when the last assistantSegment is already at the end of visible events", () => {
    const t0 = 1_783_946_500_000;
    const turn = materializeLosslessTurn({
      sessionId: "web-ocv5-1170-tail",
      agentId: "main",
      turnIndex: 4,
      clientMessageId: "m-ocv5-1170-u2",
      status: "crashed",
      turnKey: TURN_KEY,
      text: "先调工具再输出最后一段后崩溃",
      createdAt: t0 + 10_000,
      errorCode: "ENGINE_ERROR",
      errorDetail: "failed at end of final segment",
      tools: [{
        toolUseId: "tool-before",
        blockId: "tool-before",
        toolName: "Read",
        inputJson: { file_path: "a.ts" },
        inputPreview: "a.ts",
        output: "content",
        completed: true,
        isError: false,
        durationMs: 10,
        arrivedAt: t0 + 2_000,
        ts: t0 + 2_010,
        eventOrdinal: 2,
      }],
      assistantSegments: [
        { index: 0, text: "先调工具", ts: t0 + 1_000, eventOrdinal: 1 },
        { index: 1, text: "再输出最后一段后崩溃", ts: t0 + 3_000, eventOrdinal: 3 },
      ],
      // Hidden trailing runtime events after the last assistantSegment must NOT trigger a second assistant card.
      runtimeEvents: [{
        ordinal: 4,
        observedAt: t0 + 3_500,
        source: "gateway",
        payload: { type: "terminal_error", code: "ENGINE_ERROR" },
      }],
    });

    const assistants = turn.records.filter((rec) => rec.role === "assistant");
    assert.equal(assistants.length, 2, "must not append a duplicate assistant error record");
    assert.equal(assistants[0]!.payload._errorCode, undefined);
    assert.equal(assistants[1]!.id, "srv-web-ocv5-1170-tail-main-t4-s1");
    assert.equal(assistants[1]!.payload._errorCode, "ENGINE_ERROR");
    assert.equal(assistants[1]!.payload._errorDetail, "failed at end of final segment");
  });
});
