import { describe, test } from "node:test";
import assert from "node:assert/strict";
import {
  hasMeaningfulAutomaticRecoveryProgress,
  shouldDeclineLiveServiceRestartRecovery,
} from "@openclaude/protocol";
import { materializeLosslessTurn } from "../http/losslessTurnTape.js";
import {
  applyServiceRestartFold,
  foldServiceRestartLiveFrames,
  foldSyntheticServiceRestartTape,
  isSyntheticServiceRestartPayload,
} from "../db/serviceRestartLiveFold.js";

// Shape of gateway buildSyntheticCrashedTapePayload after the sink adds turnKey.
const synthetic = {
  agentId: "main",
  sessionId: "webocv5646fold",
  turnIndex: 2,
  clientMessageId: "m-ocv5-646",
  status: "crashed",
  turnKey: "a".repeat(64),
  createdAt: 1_793_102_341_000,
  text: "",
  errorCode: "SERVICE_RESTART",
  errorDetail: "任务因服务重启中断，此前已生成的过程已完整保留",
  dispatchId: "d70edbec-2cb4-4054-aab2-23f84ca7fbd6",
  attemptNo: 1,
};

const frame = (frameSeq: number, ...blocks: Array<Record<string, unknown>>) =>
  ({ type: "outbound.message", frameSeq, blocks });

describe("OCV5-646 SERVICE_RESTART live-frame fold", () => {
  test("only the bare boot-recovery tape qualifies", () => {
    assert.equal(isSyntheticServiceRestartPayload(synthetic), true);
    assert.equal(isSyntheticServiceRestartPayload({ ...synthetic, text: "partial" }), false);
    assert.equal(isSyntheticServiceRestartPayload({ ...synthetic, errorCode: "ENGINE_ERROR" }), false);
    assert.equal(isSyntheticServiceRestartPayload({ ...synthetic, status: "interrupted" }), false);
    assert.equal(isSyntheticServiceRestartPayload({ ...synthetic, tools: [] }), false);
    assert.equal(isSyntheticServiceRestartPayload({ ...synthetic, thinkingText: "x" }), false);
  });

  test("folds deltas, pairs tools, skips control frames and replayed seqs", () => {
    const folded = foldServiceRestartLiveFrames([
      frame(1, { kind: "thinking", text: "先核对", messageId: "m1" }),
      frame(2, { kind: "thinking", text: "故障", messageId: "m1" }),
      frame(3, { kind: "text", text: "要根治，", messageId: "m1" }),
      frame(3, { kind: "text", text: "要根治，", messageId: "m1" }),
      frame(4, { kind: "text", text: "不能只加重试。", messageId: "m1" }),
      frame(5, { kind: "tool_use", blockId: "tu-1", toolName: "Bash", inputJson: { command: "ls" }, inputPreview: "ls" }),
      { type: "outbound.permission_request", frameSeq: 6, requestId: "p1" },
      frame(7, { kind: "tool_result", toolUseBlockId: "tu-1", output: "a.ts" }),
      frame(8, { kind: "tool_use", blockId: "tu-2", toolName: "Read", inputPreview: "b.ts" }),
      frame(9, { kind: "text", text: "Failed to authenticate. API Error: 403", messageId: "m2" }),
    ]);
    assert.equal(folded.thinkingText, "先核对故障");
    assert.equal(folded.text, "要根治，不能只加重试。\n\nFailed to authenticate. API Error: 403");
    assert.deepEqual(folded.tools, [
      { blockId: "tu-1", toolName: "Bash", inputJson: { command: "ls" }, inputPreview: "ls", output: "a.ts", isError: false, completed: true },
      { blockId: "tu-2", toolName: "Read", inputPreview: "b.ts", output: "", isError: false, completed: false },
    ]);
  });

  test("clips oversized tool text and drops oversized input JSON", () => {
    const big = "x".repeat(70 * 1024);
    const [tool] = foldServiceRestartLiveFrames([
      frame(1, { kind: "tool_use", blockId: "tu", toolName: "Write", inputJson: { content: big }, inputPreview: big }),
      frame(2, { kind: "tool_result", toolUseBlockId: "tu", output: big }),
    ]).tools;
    assert.equal(tool!.inputJson, undefined);
    assert.ok(tool!.output.length < 65 * 1024 && tool!.output.endsWith("(已截断)"));
    assert.ok(tool!.inputPreview.length < 65 * 1024);
  });

  test("nothing streamed → the synthetic payload is returned unchanged", () => {
    const folded = foldServiceRestartLiveFrames([{ type: "outbound.permission_request" }]);
    assert.equal(applyServiceRestartFold(synthetic, folded), synthetic);
  });

  test("materialized records keep the answer, the restart code and the billing anchor", () => {
    const bare = materializeLosslessTurn(synthetic);
    const turn = materializeLosslessTurn(applyServiceRestartFold(synthetic, foldServiceRestartLiveFrames([
      frame(1, { kind: "thinking", text: "先核对", messageId: "m1" }),
      frame(2, { kind: "text", text: "要根治。", messageId: "m1" }),
      frame(3, { kind: "tool_use", blockId: "tu-1", toolName: "Bash", inputPreview: "ls" }),
    ])));
    assert.equal(turn.billingAnchorId, bare.billingAnchorId);
    assert.deepEqual(turn.records.map((record) => record.role), ["thinking", "tool", "assistant"]);
    const answer = turn.records.at(-1)!.payload as Record<string, unknown>;
    assert.equal(answer.text, "要根治。");
    assert.equal(answer._errorCode, "SERVICE_RESTART");
    assert.equal(answer._errorDetail, synthetic.errorDetail);
    assert.equal((turn.records[1]!.payload as Record<string, unknown>).partial, true);

    // Once prune has removed the frames, the tape alone still shows progress,
    // so automatic recovery keeps declining a turn that had real output.
    const records = turn.records.map((record) => record.payload);
    assert.equal(hasMeaningfulAutomaticRecoveryProgress(records), true);
    assert.equal(shouldDeclineLiveServiceRestartRecovery({ errorCode: "SERVICE_RESTART", records }), true);
    assert.equal(
      hasMeaningfulAutomaticRecoveryProgress(bare.records.map((record) => record.payload)),
      false,
    );
  });

  test("46-minute crash materialize preserves real per-record span, order, and step timings (no +1ms compression)", () => {
    const turnStartMs = 1_796_352_718_408; // 10:51:58.408 (5s after user msg at 10:51:53.238)
    const firstToolStartMs = 1_796_352_749_951; // 10:52:29.951
    const lastToolEndMs = 1_796_355_487_404; // 11:38:07.404 (~46 min later)
    const toolCount = 113;
    const stepSpacingMs = Math.floor((lastToolEndMs - 4_000 - firstToolStartMs) / (toolCount - 1));

    const payloads: Array<Record<string, unknown>> = [
      { type: "outbound.turn_status", frameSeq: 1, status: "engine_starting", ts: turnStartMs + 5 },
    ];
    let seq = 2;
    const expectedStarts: number[] = [];
    const expectedEnds: number[] = [];
    for (let i = 0; i < toolCount; i++) {
      const startTs = i === toolCount - 1 ? lastToolEndMs - 4_156 : firstToolStartMs + i * stepSpacingMs;
      const endTs = i === toolCount - 1 ? lastToolEndMs : startTs + 3_500 + (i % 5) * 200;
      expectedStarts.push(startTs);
      expectedEnds.push(endTs);
      const blockId = `agy_9edd94d59419_${(i + 2) * 2}`;
      payloads.push({
        type: "outbound.message",
        frameSeq: seq++,
        ts: startTs,
        blocks: [{ kind: "tool_use", blockId, toolName: "Bash", inputPreview: `cmd-${i}` }],
      });
      payloads.push({
        type: "outbound.message",
        frameSeq: seq++,
        ts: endTs,
        blocks: [{ kind: "tool_result", toolUseBlockId: blockId, toolName: "Bash", output: `out-${i}` }],
      });
    }

    const baseSynthetic = { ...synthetic, createdAt: turnStartMs };
    const bare = materializeLosslessTurn(baseSynthetic);
    const folded = foldServiceRestartLiveFrames(payloads);
    const turn = materializeLosslessTurn(applyServiceRestartFold(baseSynthetic, folded));

    assert.equal(turn.billingAnchorId, bare.billingAnchorId);
    assert.equal(turn.records.length, toolCount + 1);
    assert.equal(turn.records.at(-1)!.role, "assistant");

    // Timestamps must span the true ~46 minutes, never compressed to +1ms.
    const firstRecordTs = turn.records[0]!.ts;
    const lastRecordTs = turn.records.at(-1)!.ts;
    assert.equal(firstRecordTs, firstToolStartMs);
    assert.equal(lastRecordTs, lastToolEndMs);
    assert.ok(lastRecordTs - firstRecordTs > 45 * 60_000, "expected >45m span across materialized records");

    // Monotonic non-decreasing timestamps and exact per-tool timings + arrival order.
    for (let i = 0; i < toolCount; i++) {
      const rec = turn.records[i]!;
      assert.equal(rec.role, "tool");
      assert.equal(rec.ts, expectedStarts[i]);
      assert.equal(rec.payload.ts, expectedStarts[i]);
      assert.equal(rec.payload.completedAt, expectedEnds[i]);
      assert.equal(rec.payload.durationMs, expectedEnds[i]! - expectedStarts[i]!);
      if (i > 0) {
        assert.ok(rec.ts >= turn.records[i - 1]!.ts, `record ${i} ts must be non-decreasing`);
      }
    }
    assert.ok(turn.records.at(-1)!.ts >= turn.records[toolCount - 1]!.ts);
  });

  test("falls back to live frame created_at when frame.ts is missing and preserves monotonic order across clock skew and ties", async () => {
    const t0 = 1_796_352_718_000;
    const rows = [
      // Missing frame.ts, only DB created_at (Date)
      {
        payload: Buffer.from(JSON.stringify({
          type: "outbound.message",
          frameSeq: 1,
          blocks: [{ kind: "thinking", text: "阶段一排查", messageId: "m1" }],
        })),
        created_at: new Date(t0 + 10_000),
      },
      // Missing frame.ts, only DB created_at (ISO string)
      {
        payload: Buffer.from(JSON.stringify({
          type: "outbound.message",
          frameSeq: 2,
          blocks: [{ kind: "tool_use", blockId: "tu-10", toolName: "Bash", inputPreview: "ls" }],
        })),
        created_at: new Date(t0 + 60_000).toISOString(),
      },
      // Same-ms tie with tu-10 (lexicographically smaller id tu-2 must still stay AFTER tu-10!)
      {
        payload: Buffer.from(JSON.stringify({
          type: "outbound.message",
          frameSeq: 3,
          ts: t0 + 60_000,
          blocks: [{ kind: "tool_use", blockId: "tu-2", toolName: "Read", inputPreview: "a.ts" }],
        })),
        created_at: new Date(t0 + 60_002),
      },
      // Backward clock skew (5s earlier than previous frame): clamped monotonically
      {
        payload: Buffer.from(JSON.stringify({
          type: "outbound.message",
          frameSeq: 4,
          ts: t0 + 55_000,
          blocks: [{ kind: "tool_result", toolUseBlockId: "tu-10", output: "ok-10" }],
        })),
        created_at: new Date(t0 + 62_000),
      },
      // Interleaved second thinking 20 minutes later, then completion of parallel tu-2
      {
        payload: Buffer.from(JSON.stringify({
          type: "outbound.message",
          frameSeq: 5,
          blocks: [{ kind: "thinking", text: "阶段二复核", messageId: "m2" }],
        })),
        created_at: new Date(t0 + 20 * 60_000),
      },
      {
        payload: Buffer.from(JSON.stringify({
          type: "outbound.message",
          frameSeq: 6,
          ts: t0 + 25 * 60_000,
          blocks: [{ kind: "tool_result", toolUseBlockId: "tu-2", output: "ok-2" }],
        })),
        created_at: new Date(t0 + 25 * 60_005),
      },
      // Trailing non-message status frame 46 minutes after start
      {
        payload: Buffer.from(JSON.stringify({
          type: "outbound.turn_status",
          frameSeq: 7,
          status: "streaming",
        })),
        created_at: new Date(t0 + 46 * 60_000),
      },
    ];

    const fakePool = {
      async query(sql: string) {
        if (sql.includes("FROM client_session_turn_tapes")) {
          return { rows: [{ dispatch_id: synthetic.dispatchId, attempt_no: 1 }] };
        }
        if (sql.includes("SUM(octet_length")) {
          return { rows: [{ bytes: "2048" }] };
        }
        assert.match(sql, /f\.created_at/);
        return { rows };
      },
    } as never;

    const baseSynthetic = { ...synthetic, createdAt: t0 };
    const bare = materializeLosslessTurn(baseSynthetic);
    const foldedPayload = await foldSyntheticServiceRestartTape(
      fakePool,
      { sessionId: synthetic.sessionId, userId: "c:1", tapeId: "tape-1" },
      baseSynthetic,
    );
    const turn = materializeLosslessTurn(foldedPayload);

    assert.equal(turn.billingAnchorId, bare.billingAnchorId);
    assert.deepEqual(
      turn.records.map((r) => ({ role: r.role, id: r.id })),
      [
        { role: "thinking", id: "srv-webocv5646fold-main-t2-thinking-s0" },
        { role: "tool", id: "srv-webocv5646fold-main-t2-tool-tu-10" },
        { role: "tool", id: "srv-webocv5646fold-main-t2-tool-tu-2" },
        { role: "thinking", id: "srv-webocv5646fold-main-t2-thinking-s1" },
        { role: "assistant", id: "srv-webocv5646fold-main-t2" },
      ],
    );
    assert.equal(turn.records[0]!.ts, t0 + 10_000);
    assert.equal(turn.records[1]!.ts, t0 + 60_000);
    assert.equal(turn.records[1]!.payload.completedAt, t0 + 60_000);
    assert.equal(turn.records[2]!.ts, t0 + 60_000);
    assert.equal(turn.records[2]!.payload.completedAt, t0 + 25 * 60_000);
    assert.equal(turn.records[3]!.ts, t0 + 20 * 60_000);
    assert.equal(turn.records[4]!.ts, t0 + 46 * 60_000);
    for (let i = 1; i < turn.records.length; i++) {
      assert.ok(turn.records[i]!.ts >= turn.records[i - 1]!.ts);
    }
  });

  test("leading untimestamped frame does not jump past later timestamped frames", () => {
    const t0 = 1_796_352_718_000;
    const folded = foldServiceRestartLiveFrames([
      frame(1, { kind: "tool_use", blockId: "tu-early", toolName: "Bash", inputPreview: "echo 1" }),
      { type: "outbound.message", frameSeq: 2, ts: t0 + 10_000, blocks: [{ kind: "tool_use", blockId: "tu-mid", toolName: "Bash", inputPreview: "echo 2" }] },
      { type: "outbound.message", frameSeq: 3, ts: t0 + 46 * 60_000, blocks: [{ kind: "tool_result", toolUseBlockId: "tu-mid", output: "2" }] },
    ]);
    const turn = materializeLosslessTurn(applyServiceRestartFold({ ...synthetic, createdAt: t0 }, folded));
    assert.deepEqual(turn.records.map((r) => r.role), ["tool", "tool", "assistant"]);
    assert.equal(turn.records[0]!.ts, t0);
    assert.equal(turn.records[1]!.ts, t0 + 10_000);
    assert.equal(turn.records[2]!.ts, t0 + 46 * 60_000);
  });
});
