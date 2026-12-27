/**
 * CcbAdapter turn 汇总 parity 测试(M0)。
 *
 * 用注入 fake runner 逐条喂 CCB SdkMessage,断言:
 *   - EngineEvent 序列(text/thinking/tool_use/tool_result + detected 事件)顺序
 *     与旧 parser 直连路径一致;
 *   - TurnSummary 各字段(text/thinking/tools/segments/stopReason/numTurns/
 *     staleResumeId/errorKind/phantomSignals)与 TurnResult 语义逐项对齐;
 *   - 成本 delta 基线(sessionTotals ref mutate)逐字节不变;
 *   - getPartialSnapshot 中途快照(crash/interrupt 持久化主风险面);
 *   - turn 终态后 bash_output_tail 继续经旧 parser 路由(bg bash 语义),
 *     新 submitTurn 替换路由。
 *
 * Run: npx tsx --test packages/gateway/src/__tests__/ccbAdapterTurnParity.test.ts
 */

import { describe, test } from "node:test";
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";

import { CcbAdapter } from "../engine/ccbAdapter.js";
import { CREDIT_EXHAUSTED_DETAIL } from "../creditExhaustion.js";
import { IDLE_TIMEOUT_TOOL_MS, shouldTripIdleWatchdog } from "../sessionManager.js";
import { _setPlatformPricingLookupForTests } from "../usageCost.js";
import type { EngineEvent } from "../engine/engineEvents.js";
import type { TurnParams } from "../engine/engineAdapter.js";
import type { SubprocessRunner } from "../subprocessRunner.js";
import type { EngineCreateOpts } from "../engine/registry.js";
import { refreshTurnModelAuthorityLease } from "../masterTurnLease.js";

class FakeCcbRunner extends EventEmitter {
  lastActivityAt = Date.now();
  model: string | undefined = "claude-opus-4-6";
  interrupts = 0;
  submitted: Array<{ input: unknown; requestId?: string }> = [];
  updatedLeases: string[] = [];
  failLeaseUpdate = false;
  async updateTurnLease(lease: string): Promise<void> {
    this.updatedLeases.push(lease);
    if (this.failLeaseUpdate) throw new Error('stdin update failed');
  }
  consultTurnBinding:
    | { turnKey: string; turnIndex: number; configVersion: string }
    | undefined;

  setConsultTurn(
    binding: { turnKey: string; turnIndex: number; configVersion: string } | undefined,
  ): void {
    this.consultTurnBinding = binding;
  }

  interrupt(): boolean {
    this.interrupts++;
    return true;
  }
  /** stdin 可写性开关(false 模拟 control_response 写入失败)。 */
  permissionWritable = true;
  permissionResponses: Array<{ requestId: string; response: unknown }> = [];

  async submit(
    input: string | Array<{ type: string; [key: string]: unknown }>,
    requestId?: string,
  ): Promise<void> {
    this.submitted.push({ input, requestId });
  }

  sendPermissionResponse(requestId: string, response: unknown): boolean {
    if (!this.permissionWritable) return false;
    this.permissionResponses.push({ requestId, response });
    return true;
  }

  msg(m: Record<string, unknown>): void {
    this.emit("message", m);
  }

  telemetry(event: string, data: Record<string, unknown> = {}): void {
    this.emit("telemetry", {
      type: "_oc_telemetry",
      schemaVersion: 1,
      event,
      session_id: "sess-1",
      data,
      ts: Date.now(),
    });
  }
}

function makeAdapter(): { adapter: CcbAdapter; runner: FakeCcbRunner } {
  const runner = new FakeCcbRunner();
  const adapter = new CcbAdapter(
    {} as EngineCreateOpts,
    runner as unknown as SubprocessRunner,
  );
  return { adapter, runner };
}

test('CCB compares the effective launch effort env, but restarts for model and MCP changes', () => {
  const { adapter } = makeAdapter()
  const changes = { modelChanged: false, effortChanged: true, toolsetsChanged: false, nextEffort: '' }
  assert.equal(adapter.needsRestartForConfigChange(changes), false)
  assert.equal(adapter.needsRestartForConfigChange({ ...changes, nextEffort: 'high' }), true)
  assert.equal(adapter.needsRestartForConfigChange({ ...changes, modelChanged: true }), true)
  assert.equal(adapter.needsRestartForConfigChange({ ...changes, toolsetsChanged: true }), true)
})

function makeTotals(seed = 0) {
  return { totalCostUSD: seed, turns: 0, _lastCcbCumulativeCost: seed };
}

function beginTurn(
  adapter: CcbAdapter,
  events: EngineEvent[],
  overrides: Partial<TurnParams> = {},
) {
  return adapter.submitTurn({
    input: "hello",
    onEvent: (e) => events.push(e),
    sessionTotals: makeTotals(),
    toolUseIdToName: new Map(),
    ...overrides,
  });
}

// ── 标准消息构造 ──────────────────────────────────────────────────────────

test('rolling renewal keeps the fresh shared lease when stdin update fails and stops on finalization', async () => {
  const originalSet = globalThis.setTimeout;
  const originalClear = globalThis.clearTimeout;
  const timers = new Map<object, { fn: () => void; ms: number }>();
  globalThis.setTimeout = ((fn: () => void, ms: number) => {
    const handle = { unref() {} };
    timers.set(handle, { fn, ms });
    return handle;
  }) as unknown as typeof setTimeout;
  globalThis.clearTimeout = ((handle: object) => { timers.delete(handle); }) as unknown as typeof clearTimeout;
  try {
    const { adapter, runner } = makeAdapter();
    const turn = beginTurn(adapter, []);
    await turn.submitted;
    runner.failLeaseUpdate = true;
    const authority = { leaseEnvelope: 'initial' };
    const internal = adapter as any;
    const stop = internal._startLeaseRenewal(internal._activeTurn, 'turn', authority,
      (key: string, owner: { leaseEnvelope: string }, opts: any) => refreshTurnModelAuthorityLease(key, owner, {
        ...opts, renew: async () => ({ lease: 'fresh', expiresAt: 99 }),
      }));
    const [firstHandle, first] = [...timers.entries()][0]!;
    assert.equal(first.ms, 30 * 60_000);
    timers.delete(firstHandle);
    first.fn();
    for (let i = 0; i < 8; i++) await Promise.resolve();
    assert.equal(authority.leaseEnvelope, 'fresh');
    assert.deepEqual(runner.updatedLeases, ['fresh']);
    assert.equal([...timers.values()][0]?.ms, 60_000);
    stop();
    assert.equal(timers.size, 0);
    runner.msg(resultRow());
    await turn.summary;
  } finally {
    globalThis.setTimeout = originalSet;
    globalThis.clearTimeout = originalClear;
  }
});

function textDelta(text: string) {
  return {
    type: "stream_event",
    event: { type: "content_block_delta", delta: { type: "text_delta", text } },
  };
}

function thinkingDelta(thinking: string) {
  return {
    type: "stream_event",
    event: { type: "content_block_delta", delta: { type: "thinking_delta", thinking } },
  };
}

function toolUseStart(id: string, name: string, index = 0) {
  return {
    type: "stream_event",
    event: { type: "content_block_start", index, content_block: { type: "tool_use", id, name } },
  };
}

function assistantToolUse(id: string, name: string, input: Record<string, unknown>) {
  return { type: "assistant", message: { content: [{ type: "tool_use", id, name, input }] } };
}

function toolResult(id: string, content: string, isError = false) {
  return {
    type: "user",
    message: { content: [{ type: "tool_result", tool_use_id: id, content, is_error: isError }] },
  };
}

function resultRow(over: Record<string, unknown> = {}) {
  return {
    type: "result",
    total_cost_usd: 0.08,
    usage: {
      input_tokens: 10,
      output_tokens: 5,
      cache_read_input_tokens: 2,
      cache_creation_input_tokens: 1,
    },
    stop_reason: "end_turn",
    num_turns: 2,
    is_error: false,
    ...over,
  };
}

// ── Tests ─────────────────────────────────────────────────────────────────

describe("CcbAdapter turn parity", () => {
  test("完整 turn:事件序列 + TurnSummary 字段 + 成本 delta 基线", async () => {
    const { adapter, runner } = makeAdapter();
    const events: EngineEvent[] = [];
    const totals = { totalCostUSD: 0.05, turns: 3, _lastCcbCumulativeCost: 0.05 };
    const turn = adapter.submitTurn({
      input: "hello",
      requestId: "req-1",
      assistantMessageId: "srv-p-main-t4",
      thinkingMessageId: "srv-p-main-t4-thinking",
      toolMessageIdFactory: (blockId) => `srv-p-main-t4-tool-${blockId}`,
      onEvent: (e) => events.push(e),
      sessionTotals: totals,
      toolUseIdToName: new Map(),
    });
    await turn.submitted;
    assert.equal(runner.submitted.length, 1);
    assert.equal(runner.submitted[0].requestId, "req-1");

    runner.msg(thinkingDelta("mull "));
    runner.msg(textDelta("Hello "));
    runner.msg(toolUseStart("tu1", "Bash"));
    runner.msg(assistantToolUse("tu1", "Bash", { command: "ls" }));
    assert.equal(turn.pendingToolCalls, 1, "tool_use 后 pendingToolCalls=1");
    assert.equal(adapter.pendingToolCalls, 1, "adapter 级 getter 同源");
    runner.msg(toolResult("tu1", "file-a\nfile-b"));
    assert.equal(turn.pendingToolCalls, 0);
    runner.msg(textDelta("world"));
    runner.msg(resultRow());

    const summary = await turn.summary;
    assert.ok(summary, "正常终态必须带 summary");

    // —— 事件序列(与旧 parser 直连一致 + detected 事件按回调时序插入)——
    const kinds = events.map((e) =>
      e.kind === "block" ? `block:${(e.block as { kind: string }).kind}` : e.kind,
    );
    assert.deepEqual(kinds, [
      "block:thinking",
      "block:text",
      "block:tool_use", // content_block_start partial
      "tool_use_detected", // onToolUse 在 finalized snapshot block 之前
      "block:tool_use", // assistant snapshot (partial:false)
      "block:tool_result",
      "tool_result_detected", // onToolResult 在 tool_result block 之后
      "block:text",
      "usage",
      "final",
    ]);

    // canonical id 打点(v7/v7.1)
    const textBlocks = events.filter(
      (e): e is Extract<EngineEvent, { kind: "block" }> =>
        e.kind === "block" && (e.block as { kind: string }).kind === "text",
    );
    assert.equal((textBlocks[0].block as { messageId?: string }).messageId, "srv-p-main-t4-s0");
    const toolBlocks = events.filter(
      (e): e is Extract<EngineEvent, { kind: "block" }> =>
        e.kind === "block" && (e.block as { kind: string }).kind === "tool_use",
    );
    assert.equal(
      (toolBlocks[0].block as { messageId?: string }).messageId,
      "srv-p-main-t4-tool-tu1",
    );

    // —— TurnSummary 字段 parity ——
    assert.equal(summary.assistantText, "Hello world");
    assert.equal(summary.thinkingText, "mull ");
    assert.equal(summary.stopReason, "end_turn");
    assert.equal(summary.numTurns, 2);
    assert.equal(summary.isError, false);
    assert.equal(summary.errorKind, undefined);
    assert.equal(summary.staleResumeId, false);
    assert.equal(summary.tools.length, 1);
    assert.equal(summary.tools[0].toolName, "Bash");
    assert.equal(summary.tools[0].output, "file-a\nfile-b");
    // text → tool → text:pending bump 只在两段都有内容时分段
    assert.deepEqual(
      summary.assistantSegments.map((s) => ({ index: s.index, text: s.text })),
      [
        { index: 0, text: "Hello " },
        { index: 1, text: "world" },
      ],
    );
    assert.equal(summary.thinkingSegments.length, 1);
    // usage(cost = cumulative 0.08 - baseline 0.05)
    assert.deepEqual(summary.usage, {
      cost: 0.08 - 0.05,
      inputTokens: 10,
      outputTokens: 5,
      cacheReadTokens: 2,
      cacheCreationTokens: 1,
      totalTokens: 18,
    });
    // 成本 delta 基线:totals ref 被 parser 直接 mutate(逐字节不变语义)
    assert.equal(totals._lastCcbCumulativeCost, 0.08);
    assert.equal(totals.totalCostUSD, 0.05 + (0.08 - 0.05));
    assert.equal(totals.turns, 4);
    // 无 telemetry → phantomSignals unknown
    assert.equal(summary.phantomSignals.apiState, "unknown");
    assert.equal(turn.finalized, true);
  });

  test("telemetry willCallApi/skipped → phantomSignals + diagnostics", async () => {
    {
      const { adapter, runner } = makeAdapter();
      const events: EngineEvent[] = [];
      const turn = beginTurn(adapter, events);
      runner.telemetry("turn.willCallApi");
      runner.telemetry("turn.apiResponse", { stopReason: "end_turn" });
      runner.telemetry("tool.preUse", { toolName: "Bash" });
      runner.msg(resultRow());
      const summary = await turn.summary;
      assert.equal(summary?.phantomSignals.apiState, "called");
      assert.deepEqual(summary?.diagnostics, {
        hadApiResponse: true,
        apiRespStopReason: "end_turn",
        lastToolPreUse: "Bash",
        toolErrorCount: 0,
      });
    }
    {
      const { adapter, runner } = makeAdapter();
      const events: EngineEvent[] = [];
      const turn = beginTurn(adapter, events);
      runner.telemetry("turn.skipped", { reason: "slash_command" });
      runner.msg(resultRow({ total_cost_usd: 0, usage: {} }));
      const summary = await turn.summary;
      assert.equal(summary?.phantomSignals.apiState, "skipped");
      assert.equal(summary?.phantomSignals.skipReason, "slash_command");
      // 句柄级读取与 summary 同源(异常终态 summary=null 时 sessionManager 靠它)
      assert.equal(turn.getPhantomSignals().apiState, "skipped");
    }
  });

  test("OCV5-92 creditBudgetFen:live usage 达预算 → runner.interrupt();abort 诊断改写为 insufficient_credits 且只发一条 error 帧", async () => {
    // 100 fen / M input, 1000 fen / M output;CCB 路径不叠 agent 倍率。
    _setPlatformPricingLookupForTests(async () => ({
      inputPerMtok: "100",
      outputPerMtok: "1000",
      cacheReadPerMtok: "10",
      cacheWritePerMtok: "0",
      multiplier: "1.000",
    }));
    try {
      const { adapter, runner } = makeAdapter();
      const events: EngineEvent[] = [];
      const turn = beginTurn(adapter, events, { requestId: "req-credit", creditBudgetFen: 150n });
      await turn.submitted;
      runner.msg(textDelta("working "));
      // message_start: 1M input → 100 fen < 150,不得中断。
      runner.msg({
        type: "stream_event",
        event: { type: "message_start", message: { usage: { input_tokens: 1_000_000, output_tokens: 0 } } },
      });
      await new Promise((r) => setTimeout(r, 30));
      assert.equal(runner.interrupts, 0, "预算未到不得中断");
      // message_delta: +50k output → 150 fen ≥ 150,立刻 interrupt。
      runner.msg({
        type: "stream_event",
        event: { type: "message_delta", usage: { output_tokens: 50_000 } },
      });
      await new Promise((r) => setTimeout(r, 30));
      assert.equal(runner.interrupts, 1, "达预算须走 runner.interrupt()");
      // 再来一条更大的 usage 也只中断一次。
      runner.msg({
        type: "stream_event",
        event: { type: "message_delta", usage: { output_tokens: 90_000 } },
      });
      await new Promise((r) => setTimeout(r, 30));
      assert.equal(runner.interrupts, 1);
      // CCB 协作式中止落地的 result:error_during_execution 诊断。
      runner.msg(
        resultRow({
          is_error: true,
          subtype: "error_during_execution",
          stop_reason: null,
          errors: ["[ede_diagnostic] result_type=user last_content_type=n/a stop_reason=null"],
          usage: { input_tokens: 1_000_000, output_tokens: 90_000, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 },
        }),
      );
      const summary = await turn.summary;
      assert.ok(summary);
      assert.equal(summary.isError, true);
      assert.equal(summary.errorClass, "insufficient_credits");
      assert.equal(summary.errorDetail, CREDIT_EXHAUSTED_DETAIL);
      assert.equal(summary.stopReason, "error");
      assert.equal(summary.usage.outputTokens, 90_000);
      // 不能被 sessionManager 当作用户 Stop(否则前端画「已由用户停止」而非充值卡)。
      assert.equal(adapter.isUserCancellationResult(summary), false);
      const errors = events.filter((e) => e.kind === "error");
      assert.equal(errors.length, 1, "恰好一条归一化 error 帧");
      assert.equal((errors[0] as { errorClass?: string }).errorClass, "insufficient_credits");
      assert.equal((errors[0] as { error: string }).error, CREDIT_EXHAUSTED_DETAIL);
      const errorIdx = events.findIndex((e) => e.kind === "error");
      const finalIdx = events.findIndex((e) => e.kind === "final");
      assert.ok(errorIdx >= 0 && finalIdx === events.length - 1 && errorIdx < finalIdx, "error 帧在 final 之前");
    } finally {
      _setPlatformPricingLookupForTests(null);
    }
  });

  test("OCV5-92 无预算(selfhost / delegate)→ 相同 usage 不触发中断", async () => {
    _setPlatformPricingLookupForTests(async () => ({
      inputPerMtok: "100",
      outputPerMtok: "1000",
      cacheReadPerMtok: "10",
      cacheWritePerMtok: "0",
      multiplier: "1.000",
    }));
    try {
      const { adapter, runner } = makeAdapter();
      const events: EngineEvent[] = [];
      const turn = beginTurn(adapter, events, { requestId: "req-nobudget" });
      await turn.submitted;
      runner.msg({
        type: "stream_event",
        event: { type: "message_start", message: { usage: { input_tokens: 50_000_000, output_tokens: 0 } } },
      });
      await new Promise((r) => setTimeout(r, 30));
      assert.equal(runner.interrupts, 0);
      runner.msg(resultRow());
      const summary = await turn.summary;
      assert.equal(summary?.isError, false);
      assert.equal(events.filter((e) => e.kind === "error").length, 0);
    } finally {
      _setPlatformPricingLookupForTests(null);
    }
  });

  test("auth 错误分类下沉:isError+关键字 / 精确前缀 → errorKind='auth'", async () => {
    const { adapter, runner } = makeAdapter();
    const events: EngineEvent[] = [];
    const turn = beginTurn(adapter, events);
    // CCB synthetic API-error assistant(error 字段触发 text 收集)
    runner.msg({
      type: "assistant",
      error: "auth",
      message: {
        content: [{ type: "text", text: "OAuth token revoked · Please run /login" }],
      },
    });
    runner.msg(resultRow({ is_error: true, total_cost_usd: 0, usage: {} }));
    const summary = await turn.summary;
    assert.equal(summary?.isError, true);
    assert.equal(summary?.errorKind, "auth");
  });

  test("OCV5-391: a 500 whose request id happens to contain 401 is not an auth error", async () => {
    // Production 2026-10-13 03:26Z: an upstream outage's 500 carried request_id
    // 2974fcb14f233ec9667e57cb571a3401; the bare /401/ keyword turned it into
    // AUTH_ERROR ("认证状态异常") and stopped the transient retry.
    const { adapter, runner } = makeAdapter();
    const turn = beginTurn(adapter, []);
    const raw = 'API Error: 500 {"error":{"code":"INTERNAL","message":"internal error"},"request_id":"2974fcb14f233ec9667e57cb571a3401"}';
    runner.msg({ type: "assistant", error: "unknown", message: { content: [{ type: "text", text: raw }] } });
    runner.msg(resultRow({ is_error: true, total_cost_usd: 0, usage: {} }));
    const summary = await turn.summary;
    assert.equal(summary?.isError, true);
    assert.equal(summary?.errorKind, "other");

    const real = makeAdapter();
    const realTurn = beginTurn(real.adapter, []);
    real.runner.msg({ type: "assistant", error: "auth", message: { content: [{ type: "text", text: "API Error: 401 Unauthenticated" }] } });
    real.runner.msg(resultRow({ is_error: true, total_cost_usd: 0, usage: {} }));
    assert.equal((await realTurn.summary)?.errorKind, "auth");
  });

  test("MODEL_AUTHORITY_INVALID 先于泛 403/auth 分类，且不泄露原始 JSON", async () => {
    const { adapter, runner } = makeAdapter();
    const events: EngineEvent[] = [];
    const turn = beginTurn(adapter, events);
    const raw = '{"error":{"code":"MODEL_AUTHORITY_INVALID","status":403,"message":"forbidden"}}';
    runner.msg({ type: "assistant_error", error: raw });
    runner.msg(resultRow({
      is_error: true,
      subtype: "error_during_execution",
      result: raw,
      errors: [raw],
      total_cost_usd: 0,
      usage: {},
    }));

    const summary = await turn.summary;
    assert.equal(summary?.errorKind, "model_authority");
    assert.equal(summary?.assistantText, "");
    assert.deepEqual(summary?.assistantSegments, []);
    assert.equal(summary?.errorDetail, "MODEL_AUTHORITY_EXPIRED");
    assert.equal(events.some((event) => event.kind === "error"), false);
    assert.doesNotMatch(JSON.stringify(summary?.runtimeEvents), /MODEL_AUTHORITY_INVALID|forbidden/);
    assert.match(JSON.stringify(summary?.runtimeEvents), /MODEL_AUTHORITY_EXPIRED/);
  });

  test("正常完成轮的正文提到 MODEL_AUTHORITY_INVALID 不算平台凭证失效(不免单)", async () => {
    // 回归:2026-09-02/03 selfhost 6 轮 cursor-fable 成功轮因正文复述子 agent 的 403
    // 被改写成 crashed + platform_authority_expired 免单。
    const { adapter, runner } = makeAdapter();
    const events: EngineEvent[] = [];
    const turn = beginTurn(adapter, events);
    const prose = '子 agent 刚才报了 403 MODEL_AUTHORITY_INVALID,我改用本地命令继续。';
    runner.msg(textDelta(prose));
    runner.msg(resultRow({ is_error: false, result: prose }));
    const summary = await turn.summary;
    assert.equal(summary?.isError, false);
    assert.equal(summary?.errorKind, undefined);
    assert.equal(summary?.assistantText, prose);
    assert.notEqual(summary?.errorDetail, "MODEL_AUTHORITY_EXPIRED");
  });

  test("authority synthetic diagnostic preserves earlier answer in the same segment", async () => {
    const { adapter, runner } = makeAdapter();
    const events: EngineEvent[] = [];
    const turn = beginTurn(adapter, events);
    const answer = '已完成分析，修改内容已保存。';
    const raw = 'API Error: 403 {"error":{"code":"MODEL_AUTHORITY_INVALID","message":"internal lease details"}}';
    runner.msg(textDelta(answer));
    runner.msg({ type: 'assistant', error: 'unknown', message: { content: [{ type: 'text', text: raw }] } });
    runner.msg(resultRow({ is_error: true, errors: [raw], result: raw }));
    const summary = await turn.summary;
    assert.equal(summary?.errorKind, 'model_authority');
    assert.equal(summary?.assistantText, answer);
    assert.equal(summary?.assistantSegments.map((s) => s.text).join(''), answer);
    assert.doesNotMatch(JSON.stringify(summary), /internal lease details|MODEL_AUTHORITY_INVALID/);
    assert.equal(events.some((e) => e.kind === 'block' && e.block.kind === 'text' && e.block.text.includes('internal lease details')), false);
  });

  test("authority synthetic diagnostic preserves a completed tool and preceding answer", async () => {
    const { adapter, runner } = makeAdapter();
    const turn = beginTurn(adapter, []);
    runner.msg(textDelta('已读取文件。'));
    runner.msg(assistantToolUse('read-1', 'Read', { file_path: '/tmp/a' }));
    runner.msg(toolResult('read-1', 'contents'));
    const raw = '{"error":{"code":"MODEL_AUTHORITY_INVALID","message":"expired"}}';
    runner.msg({ type: 'assistant', error: 'unknown', message: { content: [{ type: 'text', text: raw }] } });
    runner.msg(resultRow({ is_error: true, errors: [raw], result: raw }));
    const summary = await turn.summary;
    assert.equal(summary?.assistantText, '已读取文件。');
    assert.equal(summary?.tools.length, 1);
    assert.equal(summary?.tools[0]?.completed, true);
    assert.doesNotMatch(JSON.stringify(summary?.assistantSegments), /MODEL_AUTHORITY_INVALID/);
  });

  test("非 auth 的 isError → errorKind='other'", async () => {
    const { adapter, runner } = makeAdapter();
    const events: EngineEvent[] = [];
    const turn = beginTurn(adapter, events);
    runner.msg({
      type: "assistant",
      error: "boom",
      message: { content: [{ type: "text", text: "upstream exploded" }] },
    });
    runner.msg(resultRow({ is_error: true }));
    const summary = await turn.summary;
    assert.equal(summary?.errorKind, "other");
  });

  test("stale --resume 检测透传:errors 数组 → staleResumeId=true", async () => {
    const { adapter, runner } = makeAdapter();
    const events: EngineEvent[] = [];
    const turn = beginTurn(adapter, events);
    runner.msg(
      resultRow({
        is_error: true,
        errors: ["No conversation found with session ID: dead-beef"],
      }),
    );
    const summary = await turn.summary;
    assert.equal(summary?.staleResumeId, true);
  });

  test("getPartialSnapshot:中途快照 = crash/interrupt 持久化数据源", async () => {
    const { adapter, runner } = makeAdapter();
    const events: EngineEvent[] = [];
    const turn = beginTurn(adapter, events);
    runner.msg(thinkingDelta("deep thought"));
    runner.msg(textDelta("partial answ"));
    runner.msg(toolUseStart("tu9", "Read"));
    runner.msg(assistantToolUse("tu9", "Read", { file_path: "/etc/hosts" }));
    runner.msg(toolResult("tu9", "127.0.0.1 localhost"));

    const snap = turn.getPartialSnapshot();
    assert.equal(snap.assistantText, "partial answ");
    assert.equal(snap.thinkingText, "deep thought");
    assert.equal(snap.completedTools.length, 1);
    assert.equal(snap.completedTools[0].toolName, "Read");
    assert.equal(snap.completedTools[0].output, "127.0.0.1 localhost");
    assert.equal(snap.assistantSegments.length, 1);
    assert.equal(snap.assistantSegments[0].text, "partial answ");
    assert.equal(snap.thinkingSegments[0].text, "deep thought");
    // 快照是拷贝:mutate 快照不影响后续快照
    snap.completedTools.pop();
    assert.equal(turn.getPartialSnapshot().completedTools.length, 1);
    assert.equal(turn.finalized, false);

    // end()(异常路径强制收尾)→ summary=null,幂等
    turn.end();
    turn.end();
    assert.equal(turn.finalized, true);
    assert.equal(await turn.summary, null);
  });

  test("turn 终态后 bash_output_tail 继续路由;新 submitTurn 替换路由", async () => {
    const { adapter, runner } = makeAdapter();
    const eventsA: EngineEvent[] = [];
    const turnA = beginTurn(adapter, eventsA);
    // F3:tail 归属靠 Bash tool_use_id 登记 —— 先发起 bg Bash 工具 tu1(否则 fail-closed
    // 会把归属不明的 tail 丢弃)。
    runner.msg(assistantToolUse("tu1", "Bash", { command: "sleep 5 &" }));
    runner.msg(textDelta("A"));
    runner.msg(resultRow());
    await turnA.summary;

    // finalized 后 tail 仍放行 → 旧 turn 的 onEvent 继续收 tool_output_tail
    runner.msg({
      type: "system",
      subtype: "bash_output_tail",
      tool_use_id: "tu1",
      tail: "bg line",
      total_bytes: 7,
    });
    const tail = eventsA.find(
      (e) => e.kind === "block" && (e.block as { kind: string }).kind === "tool_output_tail",
    );
    assert.ok(tail, "终态后 tail 应继续流经旧 parser 路由");

    // 新 turn 替换路由:后续消息只进 B
    const eventsB: EngineEvent[] = [];
    const lenA = eventsA.length;
    const turnB = beginTurn(adapter, eventsB);
    runner.msg(textDelta("B"));
    runner.msg(resultRow({ total_cost_usd: 0.09 }));
    await turnB.summary;
    assert.equal(eventsA.length, lenA, "旧 turn 不再收到新消息");
    assert.ok(
      eventsB.some((e) => e.kind === "block" && (e.block as { text?: string }).text === "B"),
    );
  });

  test("A0 owner 路由:turn1 的 bg bash tail 在 turn2 期间归位 turn1(不污染 turn2 parser)", async () => {
    const { adapter, runner } = makeAdapter();

    // turn1:发起一个 bg Bash 工具(assistant snapshot 触发 onToolUse → 登记归属)。
    const eventsA: EngineEvent[] = [];
    const postTerminalA: Array<{ block: { kind: string; tail?: string } }> = [];
    const turnA = beginTurn(adapter, eventsA, {
      onPostTerminalRuntimeEvent: (_event, block) =>
        postTerminalA.push({ block: block as { kind: string; tail?: string } }),
    });
    runner.msg(toolUseStart("tu1", "Bash"));
    runner.msg(assistantToolUse("tu1", "Bash", { command: "sleep 100 &" }));
    runner.msg(resultRow()); // turn1 终态,bg bash 仍在后台跑
    await turnA.summary;

    // turn2 激活:_routeTurn 切到 turn2。
    const eventsB: EngineEvent[] = [];
    const postTerminalB: unknown[] = [];
    const turnB = beginTurn(adapter, eventsB, {
      onPostTerminalRuntimeEvent: (event) => postTerminalB.push(event),
    });
    runner.msg(textDelta("B answering"));

    // turn1 的 bg bash 在 turn2 期间继续 emit tail(tool_use_id = tu1)。
    runner.msg({
      type: "system",
      subtype: "bash_output_tail",
      tool_use_id: "tu1",
      tail: "still running",
      total_bytes: 13,
    });

    // 断言:tail 经 turn1 的 onPostTerminalRuntimeEvent(finalized parser 的
    // onPostFinalRuntimeEvent),而非灌进 turn2。
    assert.equal(postTerminalA.length, 1, "turn1 收到其 bg bash 的 post-terminal tail");
    assert.equal(postTerminalA[0].block.kind, "tool_output_tail");
    assert.equal(postTerminalA[0].block.tail, "still running");
    assert.equal(postTerminalB.length, 0, "turn2 不该收到 turn1 的 tail");

    // turn2 的 parser 未被污染:snapshot.runtimeEvents 与事件流均无该 tail。
    const snapB = turnB.getPartialSnapshot();
    assert.equal(
      snapB.runtimeEvents.some(
        (e) => (e.payload as { subtype?: string })?.subtype === "bash_output_tail",
      ),
      false,
      "turn2 parser runtimeEvents 不含 turn1 tail",
    );
    assert.equal(
      eventsB.some(
        (e) => e.kind === "block" && (e.block as { kind: string }).kind === "tool_output_tail",
      ),
      false,
      "turn2 事件流不含 turn1 tail 的 tool_output_tail block",
    );

    // 收尾 turn2。
    runner.msg(resultRow({ total_cost_usd: 0.09 }));
    await turnB.summary;
  });

  test("F3 fail-closed:origin map 逐出后,归属不明 tail 丢弃(不回落当前 turn)", async () => {
    const { adapter, runner } = makeAdapter();
    // turn1 登记 258 个 Bash 工具 → 全局 origin map 上限 256,tu0/tu1 被逐出。
    const eventsA: EngineEvent[] = [];
    const postTerminalA: Array<{ block: { kind: string; tail?: string } }> = [];
    const turnA = beginTurn(adapter, eventsA, {
      onPostTerminalRuntimeEvent: (_e, block) =>
        postTerminalA.push({ block: block as { kind: string; tail?: string } }),
    });
    const N = 258;
    for (let i = 0; i < N; i++) {
      runner.msg(assistantToolUse(`tu${i}`, "Bash", { command: `sleep 1 &` }));
    }
    runner.msg(resultRow());
    await turnA.summary;

    // turn2 激活(不拥有任何 turn1 的 Bash id)。
    const eventsB: EngineEvent[] = [];
    const turnB = beginTurn(adapter, eventsB);
    runner.msg(textDelta("B"));

    // tu0 已被 LRU 逐出 origin map + turn2 不拥有它 → fail-closed 丢弃。
    runner.msg({ type: "system", subtype: "bash_output_tail", tool_use_id: "tu0", tail: "evicted", total_bytes: 7 });
    // tu257(最近登记,仍在册)→ 命中 → 归位 turn1。
    runner.msg({ type: "system", subtype: "bash_output_tail", tool_use_id: "tu257", tail: "retained", total_bytes: 8 });

    assert.equal(postTerminalA.length, 1, "只有仍在册的 tu257 归位 turn1;被逐出的 tu0 丢弃");
    assert.equal(postTerminalA[0].block.tail, "retained");
    // turn2 未被污染。
    assert.equal(
      turnB.getPartialSnapshot().runtimeEvents.some(
        (e) => (e.payload as { subtype?: string })?.subtype === "bash_output_tail",
      ),
      false,
      "被丢弃的 tail 绝不灌进 turn2",
    );

    runner.msg(resultRow({ total_cost_usd: 0.02 }));
    await turnB.summary;
  });

  test("F3⑤ shutdown:drain 期间的尾帧仍按 origin 归位,之后才清 map", async () => {
    class DrainRunner extends FakeCcbRunner {
      async shutdown(): Promise<void> {
        // 模拟 SIGTERM drain 期间 bg bash 迟到的一帧 tail(map 此刻应仍在)。
        this.msg({ type: "system", subtype: "bash_output_tail", tool_use_id: "tu1", tail: "drain-tail", total_bytes: 9 });
      }
    }
    const runner = new DrainRunner();
    const adapter = new CcbAdapter({} as EngineCreateOpts, runner as unknown as SubprocessRunner);
    const events: EngineEvent[] = [];
    const postTerminal: Array<{ block: { kind: string; tail?: string } }> = [];
    const turn = adapter.submitTurn({
      input: "hi",
      onEvent: (e) => events.push(e),
      sessionTotals: makeTotals(),
      toolUseIdToName: new Map(),
      onPostTerminalRuntimeEvent: (_e, block) =>
        postTerminal.push({ block: block as { kind: string; tail?: string } }),
    });
    runner.msg(assistantToolUse("tu1", "Bash", { command: "x &" }));
    runner.msg(resultRow());
    await turn.summary;

    await adapter.shutdown(); // 内部 await runner.shutdown()(emit tail)后才清 map

    assert.equal(postTerminal.length, 1, "drain 期尾帧按 origin 归位(清 map 在 await 之后)");
    assert.equal(postTerminal[0].block.tail, "drain-tail");
  });

  test("F5 活跃态:子 agent bg bash tail 正常路由进当前 turn(不被 fail-closed 误丢)", async () => {
    const { adapter, runner } = makeAdapter();
    const events: EngineEvent[] = [];
    const turn = beginTurn(adapter, events);
    // 子 agent(parent_tool_use_id 置位)发起 Bash 工具 → onBashToolObserved 登记归属
    // (onToolUse 主 agent-only 不会触发,故不能靠它登记)。
    runner.msg({
      type: "assistant",
      parent_tool_use_id: "agent-1",
      message: { content: [{ type: "tool_use", id: "sub-bash", name: "Bash", input: { command: "x &" } }] },
    });
    // 活跃 turn 内子 agent 的 bash tail(带 parent)→ 路由进当前 turn,发 tool_output_tail。
    runner.msg({
      type: "system",
      subtype: "bash_output_tail",
      tool_use_id: "sub-bash",
      parent_tool_use_id: "agent-1",
      tail: "sub output",
      total_bytes: 10,
    });
    const tail = events.find(
      (e): e is Extract<EngineEvent, { kind: "block" }> =>
        e.kind === "block" && (e.block as { kind: string }).kind === "tool_output_tail",
    );
    assert.ok(tail, "活跃态子 agent bash tail 必须路由进当前 turn(非丢弃)");
    assert.equal(
      (tail!.block as { parentToolUseId?: string }).parentToolUseId,
      "agent-1",
      "带 parent → 前端归入 Agent 卡",
    );
    assert.equal((tail!.block as { tail?: string }).tail, "sub output");
    runner.msg(resultRow());
    await turn.summary;
  });

  test("F5 post-terminal:子 agent bg bash tail 在后续 turn 期间归位 origin turn", async () => {
    const { adapter, runner } = makeAdapter();
    const eventsA: EngineEvent[] = [];
    const postTerminalA: Array<{ block: { tail?: string; parentToolUseId?: string } }> = [];
    const turnA = beginTurn(adapter, eventsA, {
      onPostTerminalRuntimeEvent: (_e, block) =>
        postTerminalA.push({ block: block as { tail?: string; parentToolUseId?: string } }),
    });
    runner.msg({
      type: "assistant",
      parent_tool_use_id: "agent-1",
      message: { content: [{ type: "tool_use", id: "sub-bash", name: "Bash", input: {} }] },
    });
    runner.msg(resultRow());
    await turnA.summary;

    const eventsB: EngineEvent[] = [];
    const turnB = beginTurn(adapter, eventsB);
    runner.msg(textDelta("B"));

    runner.msg({
      type: "system",
      subtype: "bash_output_tail",
      tool_use_id: "sub-bash",
      parent_tool_use_id: "agent-1",
      tail: "late sub",
      total_bytes: 8,
    });
    assert.equal(postTerminalA.length, 1, "子 agent post-terminal tail 归位 turn1");
    assert.equal(postTerminalA[0].block.tail, "late sub");
    assert.equal(postTerminalA[0].block.parentToolUseId, "agent-1");

    runner.msg(resultRow({ total_cost_usd: 0.01 }));
    await turnB.summary;
  });

  test("P1-6 waitingForUserInput:未决 can_use_tool 期间 true,回复/终态后 false", async () => {
    const { adapter, runner } = makeAdapter();
    const events: EngineEvent[] = [];
    const turn = beginTurn(adapter, events);
    await turn.submitted;
    assert.equal(adapter.waitingForUserInput, false, "无未决请求时不等用户");

    runner.msg({
      type: "control_request",
      request_id: "perm-1",
      request: { subtype: "can_use_tool", tool_name: "Bash", tool_use_id: "tu1", input: { command: "ls" } },
    });
    assert.equal(
      events.some((e) => e.kind === "permission_request"),
      true,
      "permission_request 事件正常透传",
    );
    assert.equal(adapter.waitingForUserInput, true, "未决 can_use_tool → idle watchdog 必须停手");

    // 写入失败(进程 stdin 不可写)不允许清集 —— 请求仍未决。
    runner.permissionWritable = false;
    assert.equal(adapter.sendPermissionResponse("perm-1", { behavior: "allow" }), false);
    assert.equal(adapter.waitingForUserInput, true, "响应未送达时仍在等用户");

    runner.permissionWritable = true;
    assert.equal(adapter.sendPermissionResponse("perm-1", { behavior: "allow" }), true);
    assert.equal(adapter.waitingForUserInput, false, "响应送达即不再等用户");

    // 第二个未决请求悬着直到 turn 终态:onFinish 清 _activeTurn → getter 自然回 false。
    runner.msg({
      type: "control_request",
      request_id: "perm-2",
      request: { subtype: "can_use_tool", tool_name: "Write", input: {} },
    });
    assert.equal(adapter.waitingForUserInput, true);
    runner.msg(resultRow());
    await turn.summary;
    assert.equal(adapter.waitingForUserInput, false, "turn 终态后不再报告等用户");
  });

  test("OCV5-177: CCB human reply renews both idle clocks after a long wait", async (t) => {
    for (const toolName of ["AskUserQuestion", "Bash"]) {
      for (const behavior of ["allow", "deny"]) {
        await t.test(`${toolName} / ${behavior}`, async (t) => {
          let now = 1_000_000;
          t.mock.method(Date, "now", () => now);
          const { adapter, runner } = makeAdapter();
          const turn = beginTurn(adapter, []);
          await turn.submitted;
          runner.msg({
            type: "control_request", request_id: "human-1",
            request: { subtype: "can_use_tool", tool_name: toolName, input: {} },
          });
          let activity = 0;
          adapter.on("activity", () => activity++);
          // No model stdout while the human is deciding. This exceeds both
          // the 15min liveness window and the 30min activity backstop.
          now += 31 * 60_000;
          const trips = () => shouldTripIdleWatchdog({
            waitingForUserInput: adapter.waitingForUserInput,
            idleMs: now - adapter.lastActivityAt,
            thresholdMs: IDLE_TIMEOUT_TOOL_MS,
          });
          assert.equal(trips(), false, "human wait itself is exempt");
          const response = { behavior, updatedInput: { answers: { Plan: "Proceed" } } };
          assert.equal(adapter.sendPermissionResponse("human-1", response), true);
          assert.deepEqual(runner.permissionResponses, [{ requestId: "human-1", response }]);
          assert.equal(adapter.waitingForUserInput, false);
          assert.equal(adapter.lastActivityAt, now, "answer starts a fresh liveness window");
          assert.equal(activity, 1, "answer refreshes the 30min activity timer as well");
          assert.equal(trips(), false, "no stdout is needed to survive the next watchdog tick");
          now += IDLE_TIMEOUT_TOOL_MS + 1;
          assert.equal(trips(), true, "genuine post-answer silence still times out");
          runner.msg(resultRow());
          await turn.summary;
        });
      }
    }
  });

  test("OCV5-177: stale, duplicate and failed CCB replies cannot renew a turn", async (t) => {
    let now = 1_000_000;
    t.mock.method(Date, "now", () => now);
    const { adapter, runner } = makeAdapter();
    const ask = (id: string) => runner.msg({
      type: "control_request", request_id: id,
      request: { subtype: "can_use_tool", tool_name: "AskUserQuestion", input: {} },
    });
    const oldTurn = beginTurn(adapter, []);
    await oldTurn.submitted;
    ask("old");
    runner.msg(resultRow());
    await oldTurn.summary;
    now += 31 * 60_000;
    assert.equal(adapter.sendPermissionResponse("old", { behavior: "allow" }), false);
    assert.equal(runner.permissionResponses.length, 0, "no delivery after terminal");

    const turn = beginTurn(adapter, []);
    await turn.submitted;
    ask("current-1");
    ask("current-2");
    const originalClock = adapter.lastActivityAt;
    let activity = 0;
    adapter.on("activity", () => activity++);
    for (const id of ["old", "unknown"]) {
      assert.equal(adapter.sendPermissionResponse(id, { behavior: "allow" }), false);
    }
    runner.permissionWritable = false;
    assert.equal(adapter.sendPermissionResponse("current-1", { behavior: "allow" }), false);
    assert.equal(adapter.lastActivityAt, originalClock);
    assert.equal(activity, 0);
    assert.equal(adapter.waitingForUserInput, true);
    runner.permissionWritable = true;
    assert.equal(adapter.sendPermissionResponse("current-1", { behavior: "allow" }), true);
    assert.equal(adapter.waitingForUserInput, true, "second request is still pending");
    assert.equal(adapter.lastActivityAt, now);
    now += 31 * 60_000;
    assert.equal(adapter.sendPermissionResponse("current-1", { behavior: "deny" }), false);
    assert.notEqual(adapter.lastActivityAt, now, "duplicate cannot buy more time");
    assert.equal(adapter.sendPermissionResponse("current-2", { behavior: "deny" }), true);
    assert.equal(adapter.waitingForUserInput, false);
    assert.equal(adapter.lastActivityAt, now, "last valid answer renews again");
    assert.equal(activity, 2, "one activity per accepted answer, none for rejected answers");
    assert.equal(runner.permissionResponses.length, 2);
    runner.msg(resultRow());
    await turn.summary;
  });

  test("activity 事件:每条原始消息 emit 一次(30-min timer refresh 信号源)", async () => {
    const { adapter, runner } = makeAdapter();
    let activity = 0;
    adapter.on("activity", () => activity++);
    const events: EngineEvent[] = [];
    beginTurn(adapter, events);
    runner.msg(textDelta("x"));
    runner.msg({ type: "system", subtype: "init" }); // parser 忽略的消息同样计活
    runner.msg(resultRow());
    assert.equal(activity, 3);
  });

  test("consult turn binding is recorded then cleared on an ordinary turn", async () => {
    const { adapter, runner } = makeAdapter();
    const events: EngineEvent[] = [];
    const consult = beginTurn(adapter, events, {
      turnKey: "turn-consult-1",
      consultTurn: { turnIndex: 3, configVersion: "cfg-v1" },
    });
    await consult.submitted;
    assert.deepEqual(runner.consultTurnBinding, {
      turnKey: "turn-consult-1",
      turnIndex: 3,
      configVersion: "cfg-v1",
    });
    runner.msg(resultRow());
    await consult.summary;
    const ordinary = beginTurn(adapter, events);
    await ordinary.submitted;
    assert.equal(runner.consultTurnBinding, undefined);
    runner.msg(resultRow());
    await ordinary.summary;
  });
});
