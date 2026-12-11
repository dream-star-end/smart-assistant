import test from "node:test";
import assert from "node:assert/strict";
import {
  allowUnsafeAutomaticCheckpoint,
  assessTurnRecoveryTape,
  shouldReplayOriginalAfterEmptyExecution,
} from "@openclaude/protocol";
import { makeDelegateProgressBlock, toNestedDelegateProgressLine } from "../../../gateway/src/delegateProgress.js";
import {
  leftoverFramesToRecoveryRecords,
  mergeTapeAndLeftoverRecoveryAssessment,
} from "../db/sessionRecoveryEvidence.js";
import { filterMonotonicLiveFramePayloads } from "../dispatch/leftoverFrameFence.js";

const progress = (phase: Parameters<typeof makeDelegateProgressBlock>[0]["phase"], executionId = "execution-a") =>
  makeDelegateProgressBlock({ runId: executionId, usageRunId: executionId, agentId: "worker", phase, text: "synthetic progress" });
const frame = (block: unknown, frameSeq?: number) => ({ type: "outbound.message", blocks: [block],
  ...(frameSeq === undefined ? {} : { frameSeq }) });
const project = (...blocks: unknown[]) => leftoverFramesToRecoveryRecords(blocks.map(block => frame(block)));
const completedTape = [{ role: "tool", toolUseId: "toolu_saved", toolName: "Bash", _completed: true,
  status: "completed", text: "persisted result" },
  { role: "assistant", text: "API Error: 503", _errorCode: "upstream_failed" }];
const eligible = (records: readonly unknown[]) => allowUnsafeAutomaticCheckpoint({
  status: "completed", errorCode: "upstream_failed", leftoverBacked: false,
  records: [...completedTape, ...records] });

test("real producer start then done supersedes its older pending frame for the existing settled-tools checkpoint", () => {
  const start = progress("start"), done = progress("done");
  assert.equal(start.usageRunId, start.runId);
  const records = project(start, done);
  assert.deepEqual(records, [{ role: "delegate-progress", _completed: true }]);
  assert.equal(assessTurnRecoveryTape(completedTape).checkpointSafe, false);
  assert.equal(eligible(records), true);
});

test("only done completes; errors, activity and unknown metadata remain pending", () => {
  for (const last of [progress("error"), progress("start"), progress("text"), progress("tool"),
    { ...progress("done"), phase: "unknown", _completed: true },
    { ...progress("done"), phase: undefined, _completed: true }]) {
    assert.equal(eligible(project(progress("start"), last)), false);
  }
});

test("display rebinding cannot change execution identity or complete a different execution", () => {
  assert.equal(eligible(project(progress("start"), { ...progress("done"), runId: "other-card", agentId: "other-agent" })), true);
  const different = { ...progress("done", "execution-b"), runId: "execution-a", agentId: "worker" };
  assert.equal(eligible(project(progress("start"), different)), false);
  const child = progress("done", "execution-child");
  const nested = toNestedDelegateProgressLine(child, { runId: "execution-a", agentId: "worker", label: "parent-child" });
  assert.equal(nested?.phase, "text");
  assert.equal(nested?.usageRunId, child.usageRunId);
  assert.equal(eligible(project(progress("start"), nested)), false);
  const richNested = toNestedDelegateProgressLine({ ...child, block: { kind: "text", text: "child answer" } },
    { runId: "execution-a", agentId: "worker", label: "parent-child" });
  assert.equal(eligible(project(progress("start"), richNested)), false);
});

test("real phase frames with absent or malformed execution keys never borrow completion", () => {
  for (const usageRunId of [undefined, null, "", " ", "contains space", "x".repeat(257), 7]) {
    assert.equal(eligible(project({ ...progress("done"), usageRunId, _completed: true })), false);
    assert.equal(eligible(project({ ...progress("start"), usageRunId }, progress("done"))), false);
  }
});

test("usage alone never creates or changes process state; an execution block in usage remains blocking", () => {
  const usage = { ...progress("usage"), usage: { inputTokens: 1 } };
  assert.deepEqual(project(usage), []);
  assert.equal(eligible(project(progress("start"), progress("done"), usage)), true);
  assert.equal(eligible(project(progress("start"), usage)), false);
  for (const block of [null, { kind: "tool_use", id: "toolu_running" }]) {
    assert.equal(eligible(project(progress("start"), progress("done"), { ...usage, block })), false);
  }
});

test("a later genuine start or activity reopens the same execution despite earlier done", () => {
  for (const phase of ["start", "tool", "thinking", "plan"] as const) {
    assert.equal(eligible(project(progress("start"), progress("done"), progress(phase))), false);
  }
});

test("legacy completion remains independent and cannot supersede a real pending execution", () => {
  assert.deepEqual(project({ kind: "delegate_progress", _completed: true }),
    [{ role: "delegate-progress", _completed: true }]);
  assert.equal(eligible(project(progress("start"), { ...progress("done"), phase: undefined, _completed: true })), false);
  const legacy = { kind: "delegate_progress", usageRunId: "execution-a", _completed: true };
  assert.equal(eligible(project(progress("start"), legacy)), false);
});

test("the existing caller fence orders sequence numbers and drops duplicates before projection", () => {
  const records = leftoverFramesToRecoveryRecords(filterMonotonicLiveFramePayloads([
    frame(progress("done"), 3), frame(progress("start"), 1),
    frame(progress("error"), 3), frame(progress("tool"), 2),
  ]));
  assert.equal(eligible(records), true);
  assert.equal(eligible(leftoverFramesToRecoveryRecords(filterMonotonicLiveFramePayloads([
    frame(progress("done"), 3), frame(progress("start"), 4),
  ]))), false);
});

test("OCV5-716: nested grandchild start -> tool -> done settles its own execution once parent also completes", () => {
  const routing = { runId: "execution-a", agentId: "worker", label: "worker↳grandchild" };
  const nestedStart = toNestedDelegateProgressLine(progress("start", "execution-grandchild"), routing);
  const nestedTool = toNestedDelegateProgressLine(progress("tool", "execution-grandchild"), routing);
  const nestedDone = toNestedDelegateProgressLine(progress("done", "execution-grandchild"), routing);
  assert.equal(nestedDone?.phase, "text");
  assert.equal(nestedDone?.nestedPhase, "done");
  assert.equal(nestedDone?.usageRunId, "execution-grandchild");
  // While parent execution-a is still running, nestedDone alone does not make the turn eligible.
  assert.equal(eligible(project(progress("start", "execution-a"), nestedStart, nestedTool, nestedDone)), false);
  // Once parent execution-a also emits done, both executions are settled and checkpoint is eligible.
  const settled = project(
    progress("start", "execution-a"),
    nestedStart,
    nestedTool,
    nestedDone,
    progress("done", "execution-a"),
  );
  assert.deepEqual(settled, [
    { role: "delegate-progress", _completed: true },
    { role: "delegate-progress", _completed: true },
  ]);
  assert.equal(eligible(settled), true);
});

test("OCV5-717: loadLeftoverRecoveryRecords queries limit+1 and fails closed when leftover stream is truncated", async () => {
  const {
    loadLeftoverRecoveryRecords,
    mergeTapeAndLeftoverRecoveryAssessment,
    isLeftoverRecoveryRecordsTruncated,
  } = await import("../db/sessionRecoveryEvidence.js");
  const seenParams: unknown[][] = [];
  const fakeClient = {
    query: async (_sql: string, params: unknown[]) => {
      seenParams.push(params);
      const limitPlusOne = Number(params[3]);
      const rows = Array.from({ length: limitPlusOne }, (_, idx) => ({
        payload: Buffer.from(
          JSON.stringify(
            frame(
              idx === 0 ? progress("start", "exec-1") : progress("done", "exec-1"),
              idx + 1,
            ),
          ),
          "utf8",
        ),
      }));
      return { rows };
    },
  };
  const truncatedRecords = await loadLeftoverRecoveryRecords(
    fakeClient as never,
    "sess-trunc",
    "c:3",
    "cm-trunc",
    5,
  );
  assert.equal(seenParams[0]?.[3], 6);
  assert.equal(isLeftoverRecoveryRecordsTruncated(truncatedRecords), true);
  assert.equal(eligible(truncatedRecords), false);
  const merged = mergeTapeAndLeftoverRecoveryAssessment(completedTape, truncatedRecords);
  assert.equal(merged.mode, "checkpoint");
  assert.equal(merged.checkpointSafe, false);

  // Even if all 5 returned frames are telemetry usage frames (so records only has
  // the _leftoverTruncated sentinel) and status="completed" / errorCode="service_restart",
  // allowUnsafeAutomaticCheckpoint and shouldDeclineLiveServiceRestartRecovery must fail closed.
  const {
    allowUnsafeAutomaticCheckpoint,
    shouldDeclineLiveServiceRestartRecovery,
  } = await import("@openclaude/protocol");
  const usageOnlyClient = {
    query: async (_sql: string, params: unknown[]) => {
      const limitPlusOne = Number(params[3]);
      const rows = Array.from({ length: limitPlusOne }, (_, idx) => ({
        payload: Buffer.from(
          JSON.stringify(
            frame(
              idx < limitPlusOne - 1
                ? { kind: "delegate_progress", phase: "usage", usageRunId: "exec-u" }
                : { kind: "tool_use", blockId: "open-tool-after-cap" },
              idx + 1,
            ),
          ),
          "utf8",
        ),
      }));
      return { rows };
    },
  };
  const usageTruncated = await loadLeftoverRecoveryRecords(
    usageOnlyClient as never,
    "sess-usage-trunc",
    "c:3",
    "cm-usage-trunc",
    5,
  );
  assert.equal(isLeftoverRecoveryRecordsTruncated(usageTruncated), true);
  assert.equal(
    allowUnsafeAutomaticCheckpoint({
      status: "completed",
      errorCode: "service_restart",
      leftoverBacked: true,
      records: usageTruncated,
    }),
    false,
  );
  assert.equal(
    shouldDeclineLiveServiceRestartRecovery({
      errorCode: "service_restart",
      records: [],
      leftoverRecords: usageTruncated,
    }),
    true,
  );
});

test("OCV5-1202: compat [error] final after outbound.error does not masquerade as assistant output or flip replay to checkpoint", () => {
  const crashedTape = [
    {
      id: "srv-webmxiec380txdcc0-main-t3",
      role: "assistant",
      text: "Pi process exited unexpectedly (code=0, signal=null)",
      status: "crashed",
      _isError: true,
      _errorCode: "ENGINE_ERROR",
      _errorDetail: "Pi process exited unexpectedly (code=0, signal=null)",
    },
  ];
  const zeroOutputFrames = filterMonotonicLiveFramePayloads([
    { type: "outbound.turn_status", status: "engine_resuming", frameSeq: 70 },
    {
      type: "outbound.error",
      code: "engine_error",
      message: "执行异常中断，请重试",
      isFinal: false,
      frameSeq: 71,
    },
    {
      type: "outbound.message",
      blocks: [{ kind: "text", text: "[error] 执行异常中断，请重试" }],
      isFinal: true,
      frameSeq: 72,
    },
  ]);

  const leftover = leftoverFramesToRecoveryRecords(zeroOutputFrames);
  assert.deepEqual(leftover, []);
  const assessment = mergeTapeAndLeftoverRecoveryAssessment(crashedTape, leftover);
  assert.equal(assessment.mode, "replay");
  assert.equal(assessment.checkpointSafe, true);
  assert.equal(assessment.leftoverBacked, false);
  assert.equal(
    shouldReplayOriginalAfterEmptyExecution({
      errorCode: "engine_error",
      records: [...crashedTape, ...leftover],
      sourceIsAutomaticRecovery: false,
      hasSuccessfulUpstreamUsage: false,
    }),
    true,
  );
});

test("OCV5-1202: real assistant text before outbound.error keeps checkpoint mode, and standalone [error] text is preserved", () => {
  const midTurnFrames = filterMonotonicLiveFramePayloads([
    {
      type: "outbound.message",
      blocks: [{ kind: "text", text: "已查到第一段结果", messageId: "srv-1-s0" }],
      isFinal: false,
      frameSeq: 10,
    },
    {
      type: "outbound.error",
      code: "engine_error",
      message: "执行异常中断，请重试",
      isFinal: false,
      frameSeq: 11,
    },
    {
      type: "outbound.message",
      blocks: [{ kind: "text", text: "[error] 执行异常中断，请重试" }],
      isFinal: true,
      frameSeq: 12,
    },
  ]);
  const midTurnLeftover = leftoverFramesToRecoveryRecords(midTurnFrames);
  assert.deepEqual(midTurnLeftover, [{ role: "assistant", text: "已查到第一段结果" }]);
  assert.equal(mergeTapeAndLeftoverRecoveryAssessment([], midTurnLeftover).mode, "checkpoint");
  assert.equal(
    shouldReplayOriginalAfterEmptyExecution({
      errorCode: "engine_error",
      records: midTurnLeftover,
      sourceIsAutomaticRecovery: false,
      hasSuccessfulUpstreamUsage: false,
    }),
    false,
  );

  // Legitimate assistant text starting with "[error]" (no preceding outbound.error) must not be dropped.
  const legitFrames = filterMonotonicLiveFramePayloads([
    {
      type: "outbound.message",
      blocks: [{ kind: "text", text: "[error] is the prefix used by legacy clients" }],
      isFinal: false,
      frameSeq: 20,
    },
  ]);
  assert.deepEqual(leftoverFramesToRecoveryRecords(legitFrames), [
    { role: "assistant", text: "[error] is the prefix used by legacy clients" },
  ]);

  // Intervening non-message status frame between outbound.error and compat final still suppresses compat final.
  const interleavedFrames = filterMonotonicLiveFramePayloads([
    { type: "outbound.error", code: "upstream_failed", message: "上游失败", frameSeq: 30 },
    { type: "outbound.turn_status", status: null, frameSeq: 31 },
    {
      type: "outbound.message",
      blocks: [{ kind: "text", text: "[error] 上游失败" }],
      isFinal: true,
      frameSeq: 32,
    },
  ]);
  assert.deepEqual(leftoverFramesToRecoveryRecords(interleavedFrames), []);
});
