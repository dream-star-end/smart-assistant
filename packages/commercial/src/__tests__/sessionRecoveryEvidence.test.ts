import test from "node:test";
import assert from "node:assert/strict";
import type { PoolClient } from "pg";
import type { MessageLike } from "@openclaude/storage";
import {
  allowUnsafeAutomaticCheckpoint,
  assessTurnRecoveryTape,
  shouldReplayOriginalAfterEmptyExecution,
} from "@openclaude/protocol";
import { makeDelegateProgressBlock, toNestedDelegateProgressLine } from "../../../gateway/src/delegateProgress.js";
import { buildSessionCrashNotice } from "../../../gateway/src/turnFrames.js";
import {
  leftoverFramesToRecoveryRecords,
  mergeTapeAndLeftoverRecoveryAssessment,
} from "../db/sessionRecoveryEvidence.js";
import { decideRecoveryEligibility } from "../db/sessions/automaticRecoveryDecision.js";
import { scheduleAutomaticRecoveryForFinalizedTurn } from "../db/sessions/pgAutoRecoveryPolicy.js";
import type { PgSessionsDeps } from "../db/sessions/deps.js";
import { fenceCrashedDockerContainerForTurn } from "../dispatch/turnRecoveryStore.js";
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

const crashNotice = buildSessionCrashNotice({
  sessionKey: "agent:main:webchat:dm:webcrash1491", peerId: "webcrash1491", agentId: "main",
});
const legacyCrashNotice = {
  type: "outbound.message", channel: "webchat", agentId: "main", isFinal: true,
  blocks: [{ kind: "text", text: "⚠️ AI 进程异常退出，下一条消息将自动恢复上下文。" }],
};

test("OCV5-1491: empty engine crash replays the question, not a continuation of the preceding task", async () => {
  const clientMessageId = "m-ocv5-1491-question";
  assert.equal(crashNotice.systemNotice, "session_crashed");
  for (const notice of [legacyCrashNotice, crashNotice]) {
    const frames = [
      { type: "outbound.turn_status", status: null, frameSeq: 3112 },
      { type: "outbound.error", code: "engine_error", isFinal: false, frameSeq: 3114 },
      { ...frame({ kind: "text", text: "[error] 任务执行遇到内部错误，请直接重试本条消息" }, 3115), isFinal: true },
      { ...notice, frameSeq: 3116 },
    ].map((item) => ({ payload: Buffer.from(JSON.stringify({ ...item, clientMessageId })) }));
    const client = {
      async query(sql: string) {
        const rows = sql.includes("FROM client_session_live_streams") ? frames : [];
        return { rows, rowCount: rows.length };
      },
    } as unknown as PoolClient;
    const jobs: Array<{ recoveryMode: string; request: { content: { text: string } } }> = [];
    const deps = { dispatch: {
      async cancelPendingPermissionPromptsForTurn() { return 0; },
      async settleStopControlsForTurn() { return 0; },
      async settleRecoveryJobForTape() { return []; },
      fenceCrashedDockerContainerForTurn,
      async enqueueAutomaticRecoveryJob(_client: PoolClient, job: (typeof jobs)[number]) {
        jobs.push(job);
        return true;
      },
    } } as unknown as PgSessionsDeps;
    const question = "都上线了吗";
    await scheduleAutomaticRecoveryForFinalizedTurn(client, {
      uid: 3n, sessionUserId: "c:3", sessionId: "webcrash1491", clientMessageId, tapeSha256: "a".repeat(64),
      currentMessages: [
        { role: "user", id: "m-ocv5-1491-prev", text: "补上构建上限", ts: 1 },
        { role: "user", id: clientMessageId, text: question, ts: 2, _routing: { model: "antigravity-gemini-4-neon" } },
      ],
      turn: {
        payload: { clientMessageId, status: "crashed", errorCode: "ENGINE_ERROR", agentId: "main", turnKey: "b".repeat(64) },
        records: [{ payload: { role: "assistant", status: "crashed", text: "conversation not found",
          _isError: true, _errorCode: "ENGINE_ERROR" } as MessageLike }],
      },
    }, deps);
    assert.equal(jobs.length, 1);
    assert.equal(jobs[0]?.recoveryMode, "replay");
    assert.equal(jobs[0]?.request.content.text, question);
  }
});

test("OCV5-1491: ignore only gateway notices, never an answer, tool or ambiguous final", () => {
  const projectFrames = leftoverFramesToRecoveryRecords;
  const text = legacyCrashNotice.blocks[0]!.text;
  const error = { type: "outbound.error", code: "engine_error" };
  const renamed = { ...crashNotice, blocks: [{ kind: "text", text: "localized notification" }] };
  const compat = { ...frame({ kind: "text", text: "[error] internal error" }), isFinal: true };
  assert.deepEqual(projectFrames([error, renamed, compat]), []);
  for (const answer of [
    { ...frame({ kind: "text", text }), isFinal: true },
    { ...legacyCrashNotice, traceId: "c".repeat(32) },
    { ...legacyCrashNotice, blocks: [{ kind: "text", text: `${text} 引用` }] },
    { ...renamed, blocks: [{ kind: "text", text, messageId: "srv-answer" }] },
    { ...renamed, isFinal: false },
  ]) {
    const rows = projectFrames([error, compat, answer, crashNotice]);
    assert.equal(rows.length, 1);
    assert.equal(assessTurnRecoveryTape(rows).mode, "checkpoint");
    assert.equal(shouldReplayOriginalAfterEmptyExecution({ errorCode: "engine_error", records: rows }), false);
  }
  const tool = { kind: "tool_use", blockId: "write-1" };
  for (const frames of [[frame(tool), error, crashNotice], [{ ...crashNotice, blocks: [...crashNotice.blocks, tool] }]]) {
    const rows = projectFrames(frames);
    assert.equal(assessTurnRecoveryTape(rows).checkpointSafe, false);
    assert.equal(shouldReplayOriginalAfterEmptyExecution({ errorCode: "engine_error", records: rows }), false);
  }
});

test("OCV5-1267: empty RUNNER_CRASHED with gateway terminal_error never fabricates checkpoint; proven REMOTE_CATALOG_DRIFT_ON_LANE replays original user message", async () => {
  const driftRecords: MessageLike[] = [
    {
      id: "srv-webmxlram6jtp92ta-main-t5-runtime-0",
      role: "runtime-event",
      text: JSON.stringify({
        code: "RUNNER_CRASHED",
        detail: "REMOTE_CATALOG_DRIFT_ON_LANE",
        status: "crashed",
        type: "terminal_error",
      }),
      ts: 1797168173946,
      status: "crashed",
      _runtimeSource: "gateway",
      _runtimeEvent: {
        type: "terminal_error",
        status: "crashed",
        code: "RUNNER_CRASHED",
        detail: "REMOTE_CATALOG_DRIFT_ON_LANE",
      },
      _hiddenRuntimeEvent: true,
    } as MessageLike,
    {
      id: "srv-webmxlram6jtp92ta-main-t5",
      role: "assistant",
      text: "REMOTE_CATALOG_DRIFT_ON_LANE",
      ts: 1797168173963,
      status: "crashed",
      _isError: true,
      _errorCode: "RUNNER_CRASHED",
      _errorDetail: "REMOTE_CATALOG_DRIFT_ON_LANE",
      usage: { inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheCreationTokens: 0 },
    } as MessageLike,
  ];

  // 1) Real scheduler entry: proven remote pre-execution admission drift replays original text ("继续")
  const enqueued: Array<{ recoveryMode: string; request: Record<string, unknown> }> = [];
  const fakeClient = {
    async query() {
      return { rows: [], rowCount: 0 };
    },
  } as unknown as PoolClient;
  const fakeDeps = {
    dispatch: {
      async cancelPendingPermissionPromptsForTurn() { return 0; },
      async settleStopControlsForTurn() { return 0; },
      async settleRecoveryJobForTape() { return []; },
      fenceCrashedDockerContainerForTurn,
      async enqueueAutomaticRecoveryJob(
        _client: unknown,
        job: { recoveryMode: string; request: Record<string, unknown> },
      ) {
        enqueued.push({ recoveryMode: job.recoveryMode, request: job.request });
        return true;
      },
      async pauseSilentRecoveryLineage() { return []; },
    },
  } as unknown as PgSessionsDeps;

  const scheduled = await scheduleAutomaticRecoveryForFinalizedTurn(
    fakeClient,
    {
      uid: 3n,
      sessionUserId: "c:3",
      sessionId: "webmxlram6jtp92ta",
      clientMessageId: "m-mxlvivrm-289-nlyb",
      tapeSha256: "a".repeat(64),
      currentMessages: [
        {
          id: "m-mxlvivrm-289-nlyb",
          role: "user",
          text: "继续",
          ts: 1797168168000,
          _routing: {
            model: "antigravity-gemini-4-neon-remote",
            effortLevel: "high",
            swarmMode: true,
            collabMode: "swarm",
          },
        } as MessageLike,
      ],
      turn: {
        payload: {
          clientMessageId: "m-mxlvivrm-289-nlyb",
          status: "crashed",
          errorCode: "RUNNER_CRASHED",
          errorDetail: "REMOTE_CATALOG_DRIFT_ON_LANE",
          agentId: "main",
          turnKey: "93cdf8d893da45e436abfcb35660eeb96025cb2169358b7a0aba9b2f7fd85f5c",
        },
        records: driftRecords.map((payload) => ({ payload })),
      },
    },
    fakeDeps,
  );

  assert.equal(scheduled.decision?.scheduled, true);
  if (scheduled.decision?.scheduled) {
    assert.equal(scheduled.decision.mode, "replay");
  }
  assert.equal(enqueued.length, 1);
  assert.equal(enqueued[0]!.recoveryMode, "replay");
  const content = enqueued[0]!.request.content as Record<string, unknown>;
  assert.equal(content.text, "继续", "must replay exact user message instead of synthetic checkpoint prompt");
  assert.equal(content.displayText, "↻ 自动重试");

  // 2) Counterexample: unknown/generic empty RUNNER_CRASHED with gateway terminal_error is declined (replay_not_proven),
  //    never silently converted into a fake checkpoint continuation.
  const genericCrashRecords: MessageLike[] = [
    {
      id: "srv-generic-runtime-0",
      role: "runtime-event",
      text: JSON.stringify({
        code: "RUNNER_CRASHED",
        detail: "子进程异常退出 (code 1)",
        status: "crashed",
        type: "terminal_error",
      }),
      status: "crashed",
      _runtimeSource: "gateway",
      _runtimeEvent: {
        type: "terminal_error",
        status: "crashed",
        code: "RUNNER_CRASHED",
        detail: "子进程异常退出 (code 1)",
      },
      _hiddenRuntimeEvent: true,
    } as MessageLike,
    {
      id: "srv-generic-err",
      role: "assistant",
      text: "子进程异常退出 (code 1)",
      status: "crashed",
      _isError: true,
      _errorCode: "RUNNER_CRASHED",
      _errorDetail: "子进程异常退出 (code 1)",
    } as MessageLike,
  ];
  const genericDecision = decideRecoveryEligibility({
    status: "crashed",
    errorCode: "RUNNER_CRASHED",
    recoveryRecords: genericCrashRecords,
    leftoverRecords: [],
    assessment: mergeTapeAndLeftoverRecoveryAssessment(genericCrashRecords, []),
    sourceIsAutomaticRecovery: false,
    hasSuccessfulUpstreamUsage: false,
    confirmedContainerRebuildServiceRestart: false,
    leftoverTruncated: false,
  });
  assert.deepEqual(genericDecision, { ok: false, reason: "replay_not_proven" });

  // 3) Confirmed container rebuild SERVICE_RESTART with only gateway terminal_error also resolves to replay (not fake checkpoint)
  const rebuildRestartRecords: MessageLike[] = [
    {
      id: "srv-restart-runtime-0",
      role: "runtime-event",
      status: "interrupted",
      _runtimeSource: "gateway",
      _runtimeEvent: {
        type: "terminal_error",
        status: "interrupted",
        code: "SERVICE_RESTART",
        detail: "gateway shutting down",
      },
      _hiddenRuntimeEvent: true,
    } as MessageLike,
    {
      id: "srv-restart-err",
      role: "assistant",
      text: "服务重启中断",
      status: "interrupted",
      _isError: true,
      _errorCode: "SERVICE_RESTART",
    } as MessageLike,
  ];
  const rebuildDecision = decideRecoveryEligibility({
    status: "interrupted",
    errorCode: "SERVICE_RESTART",
    recoveryRecords: rebuildRestartRecords,
    leftoverRecords: [],
    assessment: mergeTapeAndLeftoverRecoveryAssessment(rebuildRestartRecords, []),
    sourceIsAutomaticRecovery: false,
    hasSuccessfulUpstreamUsage: false,
    confirmedContainerRebuildServiceRestart: true,
    leftoverTruncated: false,
  });
  assert.equal(rebuildDecision.ok, true);
  if (rebuildDecision.ok) {
    assert.equal(rebuildDecision.eligibility.mode, "replay");
  }
});
