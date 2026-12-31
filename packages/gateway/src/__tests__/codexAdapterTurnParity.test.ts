import type { OpenClaudeConfig } from '@openclaude/storage';
import { clearUnusedPreheats } from '../speculativePreheat.js';
import { _buildSafeCodexRouteOverride } from '../routeOverrides.js';
/**
 * CodexAdapter turn parity 测试(M1a)。
 *
 * 深度对标 ccbAdapterTurnParity.test.ts:用 __setCodexAppServerSpawnForTests
 * 注入 fake `codex app-server` 子进程,走完整链路(adapter.submitTurn → 内核
 * drain/runTurn → JSON-RPC 握手 → thread/start|resume → 通知流 → turn/completed),
 * 在 **adapter 边界** 断言 canonical EngineEvent / TurnSummary / billing 事件 ——
 * fake-SDK RunnerMessage 形状不出现在断言里(内聚验证)。
 *
 * 覆盖(任务书 M1a 清单):JSON-RPC 握手 / thread start+resume /
 * agentMessage delta→text 块 / reasoning→thinking / commandExecution→Bash 卡 /
 * fileChange→Write|Edit / webSearch / mcpToolCall / plan / imageGeneration 落盘 /
 * turn completed→TurnSummary+billing 事件 / interrupt / approval auto-response /
 * appserver 崩溃→exit+partial snapshot / errorKind auth 分类。
 *
 * Run: npx tsx --test packages/gateway/src/__tests__/codexAdapterTurnParity.test.ts
 */

import { afterEach, describe, test } from "node:test";
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { spawn } from "node:child_process";
import { paths } from "@openclaude/storage";

import { CodexAdapter, buildCodexBillingEvent, classifyCodexErrorKind } from "../engine/codexAdapter.js";
import { __setCodexAppServerSpawnForTests, log as codexTimingLog } from "../engine/codexAppServerRunner.js";
import { CREDIT_EXHAUSTED_DETAIL } from "../creditExhaustion.js";
import { SessionManager, IDLE_TIMEOUT_TOOL_MS, shouldTripIdleWatchdog } from "../sessionManager.js";
import { _setModelCatalogClientForTests } from "../modelCatalogClient.js";
import { _setPlatformPricingLookupForTests } from "../usageCost.js";
import { engineSessionId } from "../engine/engineSessionId.js";
import type { EngineBillingEvent, EngineEvent } from "../engine/engineEvents.js";
import type { EngineCreateOpts } from "../engine/registry.js";
import type { TurnParams } from "../engine/engineAdapter.js";

// ── fake `codex app-server` proc ─────────────────────────────────────────

type JsonRpcRequest = { jsonrpc: string; id: number | string; method: string; params?: unknown };

class FakeCodexProc extends EventEmitter {
  killed = false;
  stdout = new EventEmitter();
  stderr = new EventEmitter();
  written: JsonRpcRequest[] = [];
  /** auto-responder:内核每写一个 request 调用一次;返回 result 或抛错形状。 */
  onRequest: ((req: JsonRpcRequest) => void) | null = null;
  stdin = Object.assign(new EventEmitter(), {
    write: (line: string, callback?: (error?: Error | null) => void) => {
      const req = JSON.parse(line) as JsonRpcRequest;
      this.written.push(req);
      this.onRequest?.(req);
      if (callback) setImmediate(() => callback());
      return true;
    },
  });
  kill(_sig?: string): void {
    this.killed = true;
  }
  /** 模拟子进程 stdout 一行 JSON-RPC。 */
  reply(obj: unknown): void {
    this.stdout.emit("data", Buffer.from(`${JSON.stringify(obj)}\n`, "utf8"));
  }
  respondTo(id: number | string, result: unknown): void {
    this.reply({ jsonrpc: "2.0", id, result });
  }
  notify(method: string, params: unknown): void {
    this.reply({ jsonrpc: "2.0", method, params });
  }
}

// Only the graceful-stop cases opt in. Crash, late-usage and preheat
// scenarios still control exactly when (or whether) their child closes.
function closeOnSignal(p: FakeCodexProc): string[] {
  const signals: string[] = [];
  Object.assign(p, { exitCode: null, signalCode: null });
  p.kill = (signal = "SIGTERM") => {
    signals.push(signal);
    if (p.killed) return;
    p.killed = true;
    setImmediate(() => {
      Object.assign(p, { signalCode: signal });
      p.emit("exit", null, signal);
      p.emit("close", null, signal);
    });
  };
  return signals;
}

interface Harness {
  adapter: CodexAdapter;
  events: EngineEvent[];
  billing: EngineBillingEvent[];
  sessionIds: string[];
  exits: Array<{ code: number | null; signal: string | null; crashed: boolean }>;
  spawnCalls: Array<{ cmd: string; args: string[] }>;
  proc: () => FakeCodexProc;
}

const SESSION_KEY = "agent:main:webchat:dm:codex-peer";

function makeHarness(
  opts: Partial<EngineCreateOpts> = {},
  // turn-retry 批:可选自定义 auto-responder(在 proc 生成时即装,避免默认握手
  // 竞态)。不传 → 默认全自动应答。
  customOnRequest?: (p: FakeCodexProc, req: JsonRpcRequest) => void,
): Harness {
  const procs: FakeCodexProc[] = [];
  const spawnCalls: Array<{ cmd: string; args: string[] }> = [];
  __setCodexAppServerSpawnForTests(((cmd: string, args: string[]) => {
    spawnCalls.push({ cmd, args });
    const p = new FakeCodexProc();
    // 默认 auto-responder:握手/线程/turn 全自动应答。测试可换 p.onRequest。
    p.onRequest = customOnRequest
      ? (req) => customOnRequest(p, req)
      : (req) => {
          if (req.method === "initialize") p.respondTo(req.id, {});
          else if (req.method === "thread/start") p.respondTo(req.id, { thread: { id: "thr-new-1" } });
          else if (req.method === "thread/resume") p.respondTo(req.id, {});
          else if (req.method === "turn/start") p.respondTo(req.id, { turn: { id: "turn-1", status: "inProgress" } });
          else if (req.method === "turn/interrupt") p.respondTo(req.id, {});
        };
    procs.push(p);
    return p as unknown as ReturnType<typeof spawn>;
  }) as unknown as typeof spawn);

  const adapter = new CodexAdapter({
    sessionKey: SESSION_KEY,
    agentId: "main",
    agentBaseDir: tmpdir(),
    model: "gpt-5.6-sol",
    ...opts,
  } as EngineCreateOpts);
  const events: EngineEvent[] = [];
  const billing: EngineBillingEvent[] = [];
  const sessionIds: string[] = [];
  const exits: Array<{ code: number | null; signal: string | null; crashed: boolean }> = [];
  adapter.on("billing", (b: EngineBillingEvent) => billing.push(b));
  adapter.on("session_id", (id: string) => sessionIds.push(id));
  adapter.on("exit", (info) => exits.push(info));
  return {
    adapter,
    events,
    billing,
    sessionIds,
    exits,
    spawnCalls,
    proc: () => {
      assert.ok(procs.length > 0, "no codex proc spawned yet");
      return procs[procs.length - 1];
    },
  };
}

afterEach(() => {
  __setCodexAppServerSpawnForTests(null);
});

function makeTotals(seed = 0) {
  return { totalCostUSD: seed, turns: 0, _lastCcbCumulativeCost: seed };
}

function beginTurn(h: Harness, overrides: Partial<TurnParams> = {}) {
  return h.adapter.submitTurn({
    input: "hello codex",
    onEvent: (e) => h.events.push(e),
    sessionTotals: makeTotals(),
    toolUseIdToName: new Map(),
    ...overrides,
  });
}

async function waitFor(pred: () => boolean, timeoutMs = 3000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (pred()) return;
    await new Promise((r) => setTimeout(r, 5));
  }
  throw new Error(`waitFor timed out after ${timeoutMs}ms`);
}

/** 等到 fake proc 已写出某个 method 的请求。 */
async function waitForRequest(h: Harness, method: string): Promise<JsonRpcRequest> {
  await waitFor(() => h.spawnCalls.length > 0 && h.proc().written.some((r) => r.method === method));
  return h.proc().written.find((r) => r.method === method)!;
}

function blockKinds(events: EngineEvent[]): string[] {
  return events.map((e) =>
    e.kind === "block" ? `block:${(e.block as { kind: string }).kind}` : e.kind,
  );
}

// ── tests ─────────────────────────────────────────────────────────────────

describe("CodexAdapter — 握手 / thread lifecycle", () => {
  test("only a settled local parent retires for Ultra; no extra billing, same thread on the next turn", async () => {
    const prior = process.env.OC_SELFHOST_ENGINE_LOCAL_TURNS;
    process.env.OC_SELFHOST_ENGINE_LOCAL_TURNS = "1";
    const ultra = { effort: "ultra", team: false } as const;
    const h = makeHarness({ model: "gpt-6.3-astra-400k", effortLevel: "xhigh" });
    try {
      const first = beginTurn(h, { requestId: "regular" });
      await waitForRequest(h, "turn/start");
      const old = h.proc();
      const signals = closeOnSignal(old);
      assert.equal(h.adapter.retireIdleForTurn(ultra), undefined);
      assert.deepEqual(signals, []);
      old.notify("turn/completed", { threadId: "thr-new-1", turn: { id: "turn-1", status: "completed" } });
      await first.submitted;
      assert.equal((await first.summary)?.isError, false);
      const before = h.billing.length;
      assert.equal(h.adapter.retireIdleForTurn("team-mode-prefer-delegate"), undefined);
      const closing = h.adapter.retireIdleForTurn(ultra);
      assert.ok(closing);
      await closing;
      assert.deepEqual(signals, ["SIGTERM"]);
      assert.equal(h.billing.length, before);
      assert.deepEqual(h.exits, []);
      assert.equal(h.adapter.nativeSessionId, "thr-new-1");
      assert.equal(h.spawnCalls.length, 1);
      const next = beginTurn(h, { requestId: "ultra", collabAgentPolicy: ultra });
      await new Promise<void>(resolve => setImmediate(resolve));
      const resume = await waitForRequest(h, "thread/resume");
      assert.equal((resume.params as Record<string, unknown>).threadId, "thr-new-1");
      const start = await waitForRequest(h, "turn/start");
      assert.equal((start.params as Record<string, unknown>).effort, "ultra");
      assert.equal(h.spawnCalls.length, 2);
      assert.ok(h.spawnCalls[1].args.includes("agents.enabled=true"));
      closeOnSignal(h.proc());
      h.proc().notify("turn/completed", { threadId: "thr-new-1", turn: { id: "turn-1", status: "completed" } });
      await next.submitted;
      assert.equal((await next.summary)?.isError, false);
      assert.equal(h.adapter.retireIdleForTurn(ultra), undefined);
    } finally {
      if (prior === undefined) Reflect.deleteProperty(process.env, "OC_SELFHOST_ENGINE_LOCAL_TURNS");
      else process.env.OC_SELFHOST_ENGINE_LOCAL_TURNS = prior;
      await h.adapter.shutdown();
    }
  });

  test("首 turn:spawn argv + initialize 握手 + thread/start → session_id 上报", async () => {
    const h = makeHarness();
    const turn = beginTurn(h, { requestId: "req-hs" });

    const init = await waitForRequest(h, "initialize");
    assert.deepEqual(h.spawnCalls[0].cmd, "codex");
    assert.equal(h.spawnCalls[0].args[0], "app-server");
    assert.ok(
      h.spawnCalls[0].args.includes('model_reasoning_effort="xhigh"'),
      `spawn argv should use GPT-5.6-Sol default effort xhigh: ${h.spawnCalls[0].args.join(" ")}`,
    );
    assert.ok(
      h.spawnCalls[0].args.includes("features.default_mode_request_user_input=true"),
      `default mode must expose request_user_input: ${h.spawnCalls[0].args.join(" ")}`,
    );
    assert.ok(
      h.spawnCalls[0].args.includes("features.apply_patch_streaming_events=true"),
      `Codex file changes must stream while the patch is generated: ${h.spawnCalls[0].args.join(" ")}`,
    );
    assert.deepEqual(h.spawnCalls[0].args.slice(-2), ["--listen", "stdio://"]);
    const initParams = init.params as { clientInfo?: { name?: string }; capabilities?: { experimentalApi?: boolean } };
    assert.equal(initParams.clientInfo?.name, "openclaude-gateway");
    assert.equal(initParams.capabilities?.experimentalApi, true);

    const threadStart = await waitForRequest(h, "thread/start");
    const tsParams = threadStart.params as Record<string, unknown>;
    assert.equal(tsParams.approvalPolicy, "never");
    assert.equal(tsParams.sandbox, "danger-full-access");
    assert.equal(tsParams.model, "gpt-5.6-sol");

    const turnStart = await waitForRequest(h, "turn/start");
    const turnParams = turnStart.params as { collaborationMode?: { settings?: { reasoning_effort?: unknown } } };
    assert.equal(turnParams.collaborationMode?.settings?.reasoning_effort, "xhigh");
    assert.deepEqual(h.sessionIds, ["thr-new-1"]);
    assert.equal(h.adapter.nativeSessionId, "thr-new-1");

    // 收尾:正常完成
    h.proc().notify("turn/completed", { threadId: "thr-new-1", turn: { id: "turn-1", status: "completed", durationMs: 3 } });
    const summary = await turn.summary;
    assert.ok(summary);
    assert.equal(summary.isError, false);
  });

  test("resumeSessionId → thread/resume(不新开线程);nativeSessionId 保持", async () => {
    const h = makeHarness({ resumeSessionId: "thr-old-9" } as Partial<EngineCreateOpts>);
    assert.equal(h.adapter.nativeSessionId, "thr-old-9");
    const turn = beginTurn(h);
    const resume = await waitForRequest(h, "thread/resume");
    assert.equal((resume.params as Record<string, unknown>).threadId, "thr-old-9");
    assert.equal((resume.params as Record<string, unknown>).excludeTurns, true);
    assert.equal(
      h.proc().written.some((r) => r.method === "thread/start"),
      false,
      "resume 路径不得走 thread/start",
    );
    await waitForRequest(h, "turn/start");
    h.proc().notify("turn/completed", { turn: { id: "turn-1", status: "completed" } });
    await turn.summary;
    assert.equal(h.adapter.nativeSessionId, "thr-old-9");
    // clearSessionId 双向清(adapter 视图 + 内核线程态)
    h.adapter.clearSessionId();
    assert.equal(h.adapter.nativeSessionId, null);
  });

  test("thread/goal/set 的同步通知在下一 turn parser 安装后保留平台 generation", async () => {
    const h = makeHarness();
    const first = beginTurn(h);
    await waitForRequest(h, "turn/start");
    const p = h.proc();
    p.notify("turn/completed", {
      threadId: "thr-new-1",
      turn: { id: "turn-1", status: "completed" },
    });
    await first.summary;
    h.events.length = 0;

    const fallback = p.onRequest;
    p.onRequest = (req) => {
      if (req.method !== "thread/goal/set") {
        fallback?.(req);
        return;
      }
      // Reproduce app-server stdout ordering:the notification is parsed in
      // the same chunk before the request Promise continuation resumes.
      p.notify("thread/goal/updated", {
        threadId: "thr-new-1",
        goal: {
          objective: "ship adapter goal",
          status: "paused",
          tokenBudget: 2_000,
          tokensUsed: 21,
          timeUsedSeconds: 8,
        },
      });
      p.respondTo(req.id, {});
    };
    await h.adapter.setGoalState({
      sessionId: "web-goal-adapter",
      goalId: "11111111-1111-4111-8111-111111111111",
      objective: "ship adapter goal",
      status: "paused",
      tokenBudget: 2_000,
      creditBudget: null,
      tokensUsed: 21,
      creditsUsed: "0",
      timeUsedSeconds: 8,
      stateRevision: 7,
      snapshotRevision: 9,
      createdAt: "2026-07-16T00:00:00.000Z",
      updatedAt: "2026-07-16T00:00:01.000Z",
      statusChangedAt: "2026-07-16T00:00:01.000Z",
    });
    assert.equal(h.events.length, 0, "between-turn notification waits for a live parser");

    const second = beginTurn(h);
    const goalEvent = h.events.find(
      (event) => event.kind === "block" && (event.block as { kind?: string }).kind === "goal",
    );
    assert.ok(goalEvent && goalEvent.kind === "block");
    assert.deepEqual(goalEvent.block, {
      kind: "goal",
      blockId: "codex-goal-pending",
      objective: "ship adapter goal",
      status: "paused",
      tokenBudget: 2_000,
      tokensUsed: 21,
      timeUsedSeconds: 8,
      platformGoalId: "11111111-1111-4111-8111-111111111111",
      platformStateRevision: 7,
    });
    await waitFor(() => p.written.filter((request) => request.method === "turn/start").length === 2);
    p.notify("turn/completed", {
      threadId: "thr-new-1",
      turn: { id: "turn-1", status: "completed" },
    });
    await second.summary;
  });
});

describe("CodexAdapter — 事件映射 parity(fake-SDK 不出边界)", () => {
  test("fileChange patchUpdated 累计快照实时更新同一工具卡，且 final 前不触发工具桥接/等待", async () => {
    const h = makeHarness();
    const turn = beginTurn(h, {
      toolMessageIdFactory: (toolUseId) => `srv-tool-${toolUseId}`,
    });
    await waitForRequest(h, "turn/start");
    const p = h.proc();
    const tid = { threadId: "thr-new-1", turnId: "turn-1" };
    const firstChanges = [
      {
        path: "/tmp/live.ts",
        kind: { type: "update" },
        diff: "@@\n-old\n+new",
      },
    ];
    const latestChanges = [
      {
        path: "/tmp/live.ts",
        kind: { type: "update" },
        diff: "@@\n-old\n+new\n+still generating",
      },
    ];

    p.notify("item/fileChange/patchUpdated", {
      ...tid,
      itemId: "patch-live-1",
      changes: firstChanges,
    });
    p.notify("item/fileChange/patchUpdated", {
      ...tid,
      itemId: "patch-live-1",
      changes: latestChanges,
    });

    const partialBlocks = h.events.filter(
      (event): event is Extract<EngineEvent, { kind: "block" }> =>
        event.kind === "block"
        && (event.block as { kind?: string; blockId?: string; partial?: boolean }).kind === "tool_use"
        && (event.block as { blockId?: string }).blockId === "patch-live-1",
    );
    assert.equal(partialBlocks.length, 2);
    assert.deepEqual(
      partialBlocks.map((event) => ({
        messageId: (event.block as { messageId?: string }).messageId,
        partial: (event.block as { partial?: boolean }).partial,
        changes: (event.block as { inputJson?: { changes?: unknown } }).inputJson?.changes,
      })),
      [
        {
          messageId: "srv-tool-patch-live-1",
          partial: true,
          changes: firstChanges,
        },
        {
          messageId: "srv-tool-patch-live-1",
          partial: true,
          changes: latestChanges,
        },
      ],
    );
    assert.equal(
      h.events.some((event) => event.kind === "tool_use_detected"),
      false,
      "partial UI snapshots must not trigger host tool bridges",
    );
    assert.equal(h.adapter.pendingToolCalls, 0, "partial UI snapshots must not gate turn completion");

    const partialSnapshot = turn.getPartialSnapshot();
    assert.equal(partialSnapshot.completedTools.length, 1);
    assert.equal(partialSnapshot.completedTools[0].completed, false);
    assert.equal(partialSnapshot.completedTools[0].toolName, "Edit");
    assert.deepEqual(
      (partialSnapshot.completedTools[0].inputJson as { changes?: unknown }).changes,
      latestChanges,
      "crash persistence keeps the latest exact cumulative snapshot",
    );
    assert.equal(
      partialSnapshot.runtimeEvents.some(
        (event) => {
          const payload = event.payload as { type?: string; method?: string } | null;
          return payload?.type === "openclaude_tool_snapshot"
            || payload?.method === "item/fileChange/patchUpdated";
        },
      ),
      false,
      "cumulative snapshots must not create an O(n²) durable runtime tape",
    );

    p.notify("item/started", {
      ...tid,
      item: {
        id: "patch-live-1",
        type: "fileChange",
        changes: latestChanges,
      },
    });
    assert.equal(
      h.events.filter((event) => event.kind === "tool_use_detected").length,
      1,
      "the native final tool_use establishes formal pending/bridge state exactly once",
    );
    assert.equal(h.adapter.pendingToolCalls, 1);

    p.notify("item/completed", {
      ...tid,
      item: {
        id: "patch-live-1",
        type: "fileChange",
        changes: latestChanges,
      },
    });
    await waitFor(() => h.events.some((event) => event.kind === "tool_result_detected"));
    assert.equal(h.adapter.pendingToolCalls, 0);
    p.notify("turn/completed", {
      threadId: "thr-new-1",
      turn: { id: "turn-1", status: "completed" },
    });

    const summary = await turn.summary;
    assert.ok(summary);
    assert.equal(summary.tools.length, 1);
    assert.equal(summary.tools[0].completed, true);
    assert.deepEqual(
      (summary.tools[0].inputJson as { changes?: unknown }).changes,
      latestChanges,
    );
  });

  test("完整 turn:delta→text / reasoning→thinking / commandExecution→Bash / fileChange→Write / plan / tokenUsage→TurnSummary + billing", async () => {
    const h = makeHarness();
    const totals = makeTotals(0);
    const turn = beginTurn(h, {
      requestId: "req-full",
      sessionTotals: totals,
      assistantMessageId: "srv-assistant",
      thinkingMessageId: "srv-thinking",
      toolMessageIdFactory: (blockId) => `srv-tool-${blockId}`,
    });
    await waitForRequest(h, "turn/start");
    const p = h.proc();
    const tid = { threadId: "thr-new-1", turnId: "turn-1" };

    p.notify("item/reasoning/textDelta", { ...tid, itemId: "r1", delta: "pondering " });
    p.notify("item/agentMessage/delta", { ...tid, itemId: "m1", delta: "Hello " });
    // commandExecution → Bash 卡(剥 /bin/bash -lc 壳)
    p.notify("item/started", {
      ...tid,
      item: { id: "c1", type: "commandExecution", command: "/bin/bash -lc 'ls -la'" },
    });
    p.notify("item/completed", {
      ...tid,
      item: { id: "c1", type: "commandExecution", aggregatedOutput: "file-a\nfile-b", exitCode: 0 },
    });
    // fileChange(add)→ Write 卡
    p.notify("item/started", {
      ...tid,
      item: { id: "f1", type: "fileChange", changes: [{ path: "/tmp/x.ts", kind: { type: "add" } }] },
    });
    p.notify("item/completed", {
      ...tid,
      item: { id: "f1", type: "fileChange", changes: [{ path: "/tmp/x.ts", kind: { type: "add" } }] },
    });
    // plan(原生 plan 更新 → plan 块)
    p.notify("turn/plan/updated", {
      ...tid,
      explanation: "step plan",
      plan: [{ step: "调研", status: "completed" }, { step: "实现", status: "inProgress" }],
    });
    p.notify("item/agentMessage/delta", { ...tid, itemId: "m1", delta: "world" });
    // usage(anthropic shape 折算:input 是 cached+非 cached 总量,须减去 cached)
    p.notify("thread/tokenUsage/updated", {
      ...tid,
      tokenUsage: {
        last: { cachedInputTokens: 100, inputTokens: 300, outputTokens: 40, reasoningOutputTokens: 8, totalTokens: 340 },
        total: { cachedInputTokens: 100, inputTokens: 300, outputTokens: 40, reasoningOutputTokens: 8, totalTokens: 340 },
      },
    });
    p.notify("turn/completed", { threadId: "thr-new-1", turn: { id: "turn-1", status: "completed", durationMs: 42 } });

    const summary = await turn.summary;
    assert.ok(summary, "正常终态必须带 summary");

    // billing 事件:engine-reported 侧信道,先于 final(内容事件流里 final 是最后一个)
    assert.equal(h.billing.length, 1);
    const b = h.billing[0];
    assert.equal(b.requestId, "req-full");
    assert.equal(b.engineSessionId, engineSessionId(SESSION_KEY));
    assert.equal(b.status, "success");
    // durationMs 是内核 runTurn 的 wall-clock(Date.now - startedAt),非通知里的
    // turn.durationMs —— 只锁类型/非负,不锁具体值。
    assert.ok(typeof b.durationMs === "number" && b.durationMs >= 0);
    assert.deepEqual(b.usage, {
      input_tokens: 200, // 300 - 100 cached(双计费修正)
      output_tokens: 40,
      cache_read_input_tokens: 100,
      cache_creation_input_tokens: 0,
      reasoning_output_tokens: 8,
    });

    // EngineEvent 序列(canonical;fake-SDK 形状不在断言面)
    const kinds = blockKinds(h.events);
    assert.deepEqual(kinds, [
      "block:thinking",
      "block:text",
      "tool_use_detected",
      "block:tool_use", // Bash
      "block:tool_result",
      "tool_result_detected",
      "tool_use_detected",
      "block:tool_use", // Write
      "block:tool_result",
      "tool_result_detected",
      "block:plan",
      "block:text",
      "call_usage",
      "usage", // thread/tokenUsage/updated live snapshot
      "usage", // result.usage authoritative terminal replacement
      "final",
    ]);
    const callUsage = h.events.find(
      (event): event is Extract<EngineEvent, { kind: "call_usage" }> =>
        event.kind === "call_usage",
    );
    assert.deepEqual(callUsage?.call.usage, {
      totalTokens: 340,
      inputTokens: 200,
      outputTokens: 40,
      cacheReadTokens: 100,
    });
    assert.equal(callUsage?.call.callId, "codex-1");
    assert.deepEqual(
      new Set(callUsage?.call.targetIds),
      new Set([
        "srv-thinking-s0",
        "srv-assistant-s0",
        "srv-assistant-s1",
        "c1",
        "f1",
        "codex-plan-turn-1",
      ]),
      "one exact model call must bind every canonical reasoning/text/tool/plan card it produced",
    );
    const toolBlocks = h.events.filter(
      (e): e is Extract<EngineEvent, { kind: "block" }> =>
        e.kind === "block" && (e.block as { kind: string }).kind === "tool_use",
    );
    assert.equal((toolBlocks[0].block as { toolName?: string }).toolName, "Bash");
    // shell 壳剥离(/bin/bash -lc '...' → 原始命令)进 inputJson(assistant 快照帧)
    assert.equal(
      ((toolBlocks[0].block as { inputJson?: { command?: string } }).inputJson)?.command,
      "ls -la",
    );
    assert.equal((toolBlocks[1].block as { toolName?: string }).toolName, "Write");
    const detectedBash = h.events.find(
      (event): event is Extract<EngineEvent, { kind: "tool_result_detected" }> =>
        event.kind === "tool_result_detected" && event.result.toolName === "Bash",
    );
    assert.equal(detectedBash?.result.exitCode, 0);
    assert.equal(detectedBash?.result.terminationReason, "exit_code");

    // TurnSummary parity
    assert.equal(summary.assistantText, "Hello world");
    assert.equal(summary.thinkingText, "pondering ");
    assert.equal(summary.isError, false);
    assert.equal(summary.errorKind, undefined);
    assert.equal(summary.staleResumeId, false);
    assert.equal(summary.tools.length, 2);
    assert.equal(summary.tools[0].toolName, "Bash");
    assert.equal(summary.tools[0].output, "file-a\nfile-b");
    // codex 无 telemetry → phantom 恒 unknown(上层 legacy 启发式兜底)
    assert.equal(summary.phantomSignals.apiState, "unknown");
    assert.equal(summary.phantomSignals.skipReason, null);
    assert.equal(turn.getPhantomSignals().apiState, "unknown");
    // 成本 delta 基线:codex result 帧 total_cost_usd 恒 0 → cost 0,turns +1
    assert.equal(summary.usage.cost, 0);
    assert.equal(totals.totalCostUSD, 0);
    assert.equal(totals.turns, 1);
    // usage 进 summary(anthropic shape)
    assert.equal(summary.usage.inputTokens, 200);
    assert.equal(summary.usage.outputTokens, 40);
    assert.equal(summary.usage.cacheReadTokens, 100);
    assert.equal(summary.usage.totalTokens, 340);
  });

  test("webSearch / mcpToolCall item → codex:<type> 工具卡(前端通用降级契约)", async () => {
    const h = makeHarness();
    const turn = beginTurn(h);
    await waitForRequest(h, "turn/start");
    const p = h.proc();
    const tid = { threadId: "thr-new-1", turnId: "turn-1" };
    p.notify("item/started", { ...tid, item: { id: "w1", type: "webSearch", query: "openclaude" } });
    p.notify("item/completed", { ...tid, item: { id: "w1", type: "webSearch", results: 3 } });
    p.notify("item/started", { ...tid, item: { id: "mc1", type: "mcpToolCall", server: "openclaude_memory", tool: "memory" } });
    p.notify("item/completed", { ...tid, item: { id: "mc1", type: "mcpToolCall", status: "completed" } });
    p.notify("turn/completed", { turn: { id: "turn-1", status: "completed" } });
    const summary = await turn.summary;
    assert.ok(summary);
    assert.deepEqual(
      summary.tools.map((t) => t.toolName),
      ["codex:webSearch", "codex:mcpToolCall"],
    );
    const toolUseBlocks = h.events.filter(
      (e): e is Extract<EngineEvent, { kind: "block" }> =>
        e.kind === "block" && (e.block as { kind: string }).kind === "tool_use",
    );
    assert.deepEqual(
      toolUseBlocks.map((e) => (e.block as { toolName?: string }).toolName),
      ["codex:webSearch", "codex:mcpToolCall"],
    );
  });

  test("structured item failures survive runner → parser with exact reasons", async () => {
    const h = makeHarness();
    const turn = beginTurn(h);
    await waitForRequest(h, "turn/start");
    const p = h.proc();
    const tid = { threadId: "thr-new-1", turnId: "turn-1" };
    p.notify("item/started", {
      ...tid,
      item: { id: "mc-failed", type: "mcpToolCall", server: "example", tool: "lookup" },
    });
    p.notify("item/completed", {
      ...tid,
      item: {
        id: "mc-failed",
        type: "mcpToolCall",
        status: "failed",
        error: { message: "remote rejected request" },
      },
    });
    p.notify("item/started", {
      ...tid,
      item: { id: "web-cancelled", type: "webSearch", query: "cancel me" },
    });
    p.notify("item/completed", {
      ...tid,
      item: { id: "web-cancelled", type: "webSearch", status: "cancelled" },
    });
    p.notify("turn/completed", { turn: { id: "turn-1", status: "completed" } });
    await turn.summary;

    const results = h.events
      .filter(
        (event): event is Extract<EngineEvent, { kind: "tool_result_detected" }> =>
          event.kind === "tool_result_detected",
      )
      .map((event) => event.result);
    assert.deepEqual(
      results.map((result) => [
        result.toolName,
        result.isError,
        result.terminationReason,
      ]),
      [
        ["codex:mcpToolCall", true, "tool_error"],
        ["codex:webSearch", true, "cancelled"],
      ],
    );
  });

  test("imageGeneration savedPath → 落盘 public dir + 附件口径 text 块 + tool_result", async () => {
    const srcDir = await mkdtemp(join(tmpdir(), "codex-adapter-img-"));
    try {
      const saved = join(srcDir, "ig_beef.png");
      await writeFile(saved, Buffer.from("89504e470d0a1a0a", "hex"));
      const h = makeHarness();
      const turn = beginTurn(h);
      await waitForRequest(h, "turn/start");
      const p = h.proc();
      const tid = { threadId: "thr-new-1", turnId: "turn-1" };
      p.notify("item/started", { ...tid, item: { id: "ig1", type: "imageGeneration", status: "in_progress" } });
      p.notify("item/completed", { ...tid, item: { id: "ig1", type: "imageGeneration", savedPath: saved } });
      p.notify("turn/completed", { turn: { id: "turn-1", status: "completed" } });
      const summary = await turn.summary;
      assert.ok(summary);
      const expectedPublic = join(paths.generatedDir, "codex-thr-new-1-ig_beef.png");
      assert.ok(existsSync(expectedPublic), "image must be copied into public generated dir");
      // 附件识别口径:绝对路径独行出现在 assistantText(前端 media 识别契约)
      assert.ok(summary.assistantText.includes(`\n${expectedPublic}\n`), summary.assistantText);
      const trBlock = h.events.find(
        (e) => e.kind === "block" && (e.block as { kind: string }).kind === "tool_result",
      );
      assert.ok(trBlock, "imageGeneration 卡需要 tool_result 收尾");
      await rm(expectedPublic, { force: true });
    } finally {
      await rm(srcDir, { recursive: true, force: true });
    }
  });
});

describe("CodexAdapter — interrupt / approval / 崩溃", () => {
  test("OCV5-522: same-stack Stop before engine start retains exactly one owned terminal billing", async () => {
    const h = makeHarness();
    const order: string[] = [];
    const turnKey = "c".repeat(64);
    h.adapter.on("billing", () => order.push("billing"));
    const turn = beginTurn(h, { requestId: "req-immediate-stop", turnKey });
    assert.equal(h.adapter.interrupt(), true);
    void turn.summary.then(() => order.push("summary"));
    const summary = await turn.summary;
    assert.ok(summary);
    assert.equal(summary.isError, true);
    assert.equal(summary.stopReason, "interrupted");
    assert.equal(h.proc().written.some((r) => r.method === "turn/start"), false);
    assert.equal(h.billing.length, 1, "the real pre-start cancellation result must retain its billing");
    assert.equal(h.billing[0].requestId, "req-immediate-stop");
    assert.equal(h.billing[0].turnKey, turnKey);
    assert.equal(h.billing[0].engineSessionId, engineSessionId(SESSION_KEY));
    assert.equal(h.billing[0].status, "error");
    assert.equal(h.billing[0].terminalCode, "USER_CANCELLED");
    assert.equal(h.billing[0].usage, undefined, "preserve the original no-usage frame without synthesizing tokens");
    assert.deepEqual(order, ["billing", "summary"]);
    assert.deepEqual(await h.adapter.writeDelegateTerminal({} as never, "late child"), {
      ok: false, processAlive: true,
    });
  });

  test("OCV5-522: a synchronous kernel result has billing ownership before submit returns", async () => {
    const h = makeHarness();
    const kernel = (h.adapter as unknown as { kernel: { submit: (...args: unknown[]) => Promise<void>; emit: (event: string, msg: unknown) => boolean } }).kernel;
    kernel.submit = async () => {
      kernel.emit("message", {
        type: "result", subtype: "success", is_error: false,
        requestId: "req-synchronous", result: "", num_turns: 1,
        duration_ms: 1, total_cost_usd: 0,
        usage: { input_tokens: 7, output_tokens: 2 },
      });
    };
    const turn = beginTurn(h, { requestId: "req-synchronous" });
    const summary = await turn.summary;
    assert.ok(summary);
    assert.equal(summary.isError, false);
    assert.equal(h.billing.length, 1);
    assert.equal(h.billing[0].requestId, "req-synchronous");
    assert.equal(h.billing[0].status, "success");
    assert.equal(h.billing[0].usage?.output_tokens, 2);
  });

  test("OCV5-522: a stale result from A cannot bill or finish the routed turn B", async () => {
    const h = makeHarness();
    const first = beginTurn(h, { requestId: "req-owner-a" });
    await waitForRequest(h, "turn/start");
    h.proc().notify("turn/completed", { turn: { id: "turn-1", status: "completed" } });
    await first.summary;
    assert.equal(h.billing.length, 1);
    const second = beginTurn(h, { requestId: "req-owner-b" });
    await waitFor(() => h.proc().written.filter((r) => r.method === "turn/start").length === 2);
    let secondFinished = false;
    void second.summary.then(() => { secondFinished = true; });
    const kernel = (h.adapter as unknown as { kernel: { emit: (event: string, msg: unknown) => boolean } }).kernel;
    kernel.emit("message", {
      type: "result", subtype: "success", is_error: false,
      requestId: "req-owner-a", result: "", num_turns: 1,
      duration_ms: 3, total_cost_usd: 0,
      usage: { input_tokens: 999, output_tokens: 99 },
    });
    await Promise.resolve();
    assert.equal(secondFinished, false, "a foreign result must not finalize the current parser");
    assert.equal(h.billing.length, 1, "a duplicate foreign result must not create another billing");
    h.proc().notify("turn/completed", { turn: { id: "turn-1", status: "completed" } });
    await second.summary;
    assert.equal(h.billing.length, 2);
    assert.equal(h.billing[1].requestId, "req-owner-b");
  });

  test("OCV5-522: a genuine success racing Stop retains its actual positive usage", async () => {
    const h = makeHarness();
    const turn = beginTurn(h, { requestId: "req-stop-success" });
    await waitForRequest(h, "turn/start");
    const tid = { threadId: "thr-new-1", turnId: "turn-1" };
    h.proc().notify("thread/tokenUsage/updated", {
      ...tid,
      tokenUsage: {
        last: { cachedInputTokens: 0, inputTokens: 10, outputTokens: 4, reasoningOutputTokens: 0, totalTokens: 14 },
        total: { cachedInputTokens: 0, inputTokens: 10, outputTokens: 4, reasoningOutputTokens: 0, totalTokens: 14 },
      },
    });
    assert.equal(h.adapter.interrupt(), true);
    h.proc().notify("turn/completed", { turn: { id: "turn-1", status: "completed" } });
    const summary = await turn.summary;
    assert.ok(summary);
    assert.equal(summary.isError, false);
    assert.equal(h.billing.length, 1);
    assert.equal(h.billing[0].status, "success");
    assert.equal(h.billing[0].terminalCode, undefined);
    assert.equal(h.billing[0].usage?.output_tokens, 4);
  });

  test("interrupt:活跃 turn → turn/interrupt 请求;interrupted 终态仍带 usage billing", async () => {
    const h = makeHarness();
    const turn = beginTurn(h, { requestId: "req-int" });
    await waitForRequest(h, "turn/start");
    const p = h.proc();
    const tid = { threadId: "thr-new-1", turnId: "turn-1" };
    const signals = closeOnSignal(p);
    p.notify("item/agentMessage/delta", { ...tid, itemId: "m1", delta: "partial before stop" });
    p.notify("thread/tokenUsage/updated", {
      ...tid,
      tokenUsage: {
        last: { cachedInputTokens: 0, inputTokens: 10, outputTokens: 4, reasoningOutputTokens: 0, totalTokens: 14 },
        total: { cachedInputTokens: 0, inputTokens: 10, outputTokens: 4, reasoningOutputTokens: 0, totalTokens: 14 },
      },
    });

    assert.equal(h.adapter.interrupt(), true);
    assert.deepEqual(await h.adapter.writeDelegateTerminal({} as never, "late child"), {
      ok: false,
      processAlive: true,
    });
    await waitForRequest(h, "turn/interrupt");
    const ir = h.proc().written.find((r) => r.method === "turn/interrupt")!;
    assert.deepEqual(ir.params, { threadId: "thr-new-1", turnId: "turn-1" });

    p.notify("turn/completed", { turn: { id: "turn-1", status: "interrupted", durationMs: 7 } });
    const summary = await turn.summary;
    assert.deepEqual(signals, ["SIGTERM"]);
    assert.ok(summary);
    assert.equal(summary.isError, true);
    // 中断计费部分工作量(codex 已扣的 token 要上报)
    assert.equal(h.billing.length, 1);
    assert.equal(h.billing[0].status, "error");
    assert.equal(h.billing[0].terminalCode, "USER_CANCELLED");
    assert.equal(h.billing[0].usage?.output_tokens, 4);
    assert.equal(Object.prototype.hasOwnProperty.call(h.billing[0], "errorReason"), false);
  });

  test("OCV5-92 creditBudgetFen:累计 usage 达预算 → turn/interrupt;终态 insufficient_credits,billing 仍按 success 入账(非 USER_CANCELLED)", async () => {
    // 100 fen / M input, 1000 fen / M output;agent 倍率 2.000 与 codexFinalizer 同口径。
    _setPlatformPricingLookupForTests(async () => ({
      inputPerMtok: "100",
      outputPerMtok: "1000",
      cacheReadPerMtok: "10",
      cacheWritePerMtok: "0",
      multiplier: "1.000",
    }));
    _setModelCatalogClientForTests({
      get configured() { return true; },
      async lookupAgentCostMultiplier() { return "2.000"; },
    } as never);
    try {
      const h = makeHarness();
      const turn = beginTurn(h, { requestId: "req-credit", creditBudgetFen: 200n });
      await waitForRequest(h, "turn/start");
      const p = h.proc();
      const tid = { threadId: "thr-new-1", turnId: "turn-1" };
      const signals = closeOnSignal(p);
      p.notify("item/agentMessage/delta", { ...tid, itemId: "m1", delta: "still under budget" });
      // 50 fen × 2 = 100 fen < 200:不得中断。
      p.notify("thread/tokenUsage/updated", {
        ...tid,
        tokenUsage: {
          last: { cachedInputTokens: 0, inputTokens: 500_000, outputTokens: 0, reasoningOutputTokens: 0, totalTokens: 500_000 },
          total: { cachedInputTokens: 0, inputTokens: 500_000, outputTokens: 0, reasoningOutputTokens: 0, totalTokens: 500_000 },
        },
      });
      await new Promise((r) => setTimeout(r, 30));
      assert.equal(p.written.some((r) => r.method === "turn/interrupt"), false, "预算未到不得中断");
      // 100 fen × 2 = 200 fen ≥ 200:立刻 turn/interrupt。
      p.notify("thread/tokenUsage/updated", {
        ...tid,
        tokenUsage: {
          last: { cachedInputTokens: 0, inputTokens: 500_000, outputTokens: 0, reasoningOutputTokens: 0, totalTokens: 500_000 },
          total: { cachedInputTokens: 0, inputTokens: 1_000_000, outputTokens: 0, reasoningOutputTokens: 0, totalTokens: 1_000_000 },
        },
      });
      await waitForRequest(h, "turn/interrupt");
      p.notify("turn/completed", { turn: { id: "turn-1", status: "interrupted", durationMs: 7 } });
      const summary = await turn.summary;
      assert.deepEqual(signals, ["SIGTERM"]);
      assert.ok(summary);
      assert.equal(summary.isError, true);
      assert.equal(summary.errorClass, "insufficient_credits");
      assert.equal(summary.errorDetail, CREDIT_EXHAUSTED_DETAIL);
      assert.equal(summary.stopReason, "error");
      // 已消耗 token 照扣:success 入账,禁止 USER_CANCELLED / CODEX_ERROR 免单。
      assert.equal(h.billing.length, 1);
      assert.equal(h.billing[0].status, "success");
      assert.equal(h.billing[0].terminalCode, undefined);
      assert.equal(h.billing[0].usage?.input_tokens, 1_000_000);
    } finally {
      _setPlatformPricingLookupForTests(null);
      _setModelCatalogClientForTests(null);
    }
  });

  test("无活跃 turn / 无进程 → interrupt() = false", () => {
    const h = makeHarness();
    assert.equal(h.adapter.interrupt(), false);
  });

  test("approval 反向请求 → 受控 auto-approve;未知 server method → -32601 fail-fast", async () => {
    const h = makeHarness();
    const turn = beginTurn(h);
    await waitForRequest(h, "turn/start");
    const p = h.proc();
    const before = p.written.length;
    p.reply({ jsonrpc: "2.0", id: "srv-1", method: "item/commandExecution/requestApproval", params: {} });
    p.reply({ jsonrpc: "2.0", id: "srv-2", method: "execCommandApproval", params: {} });
    p.reply({ jsonrpc: "2.0", id: "srv-3", method: "totally/unknown", params: {} });
    await waitFor(() => p.written.length >= before + 3);
    const responses = p.written.slice(before) as unknown as Array<Record<string, unknown>>;
    assert.deepEqual(responses[0], { jsonrpc: "2.0", id: "srv-1", result: { decision: "acceptForSession" } });
    assert.deepEqual(responses[1], { jsonrpc: "2.0", id: "srv-2", result: { decision: "approved_for_session" } });
    assert.equal((responses[2].error as { code: number }).code, -32601);
    // 浏览器 permission 卡不参与 codex 审批(容器即沙箱)
    assert.equal(h.adapter.sendPermissionResponse("whatever", {}), false);
    assert.equal(h.events.some((e) => e.kind === "permission_request"), false);
    p.notify("turn/completed", { turn: { id: "turn-1", status: "completed" } });
    await turn.summary;
  });

  test("requestUserInput → 复用 AskUserQuestion permission 事件并回写精确 answers schema", async () => {
    const h = makeHarness();
    const turn = beginTurn(h);
    await waitForRequest(h, "turn/start");
    const p = h.proc();
    const reverseRequest = {
      jsonrpc: "2.0",
      id: "srv-user-input-1",
      method: "item/tool/requestUserInput",
      params: {
        threadId: "thr-new-1",
        turnId: "turn-1",
        itemId: "ask-1",
        questions: [
          {
            id: "color",
            header: "Color",
            question: "Which color?",
            isOther: true,
            isSecret: false,
            options: [
              { label: "Red", description: "Warm." },
              { label: "Blue", description: "Cool." },
            ],
          },
        ],
        autoResolutionMs: 60_000,
      },
    };

    p.reply(reverseRequest);
    await waitFor(() => h.events.some((e) => e.kind === "permission_request"));
    assert.equal(h.adapter.waitingForUserInput, true);
    assert.equal(
      h.events.some((e) => e.kind === "turn_status" && e.status === "waiting_for_user"),
      true,
    );
    const permissionEvents = h.events.filter((e) => e.kind === "permission_request");
    assert.equal(permissionEvents.length, 1);
    const permission = permissionEvents[0];
    assert.equal(permission.kind, "permission_request");
    assert.equal(permission.request.toolName, "AskUserQuestion");
    assert.equal(permission.request.toolUseId, "ask-1");
    assert.match(permission.request.requestId, /^codex-user-input:turn-1:ask-1:\d+$/);
    assert.deepEqual(permission.request.input, {
      questions: [
        {
          id: "color",
          header: "Color",
          question: "Which color?",
          multiSelect: false,
          isOther: true,
          isSecret: false,
          options: [
            { label: "Red", description: "Warm." },
            { label: "Blue", description: "Cool." },
          ],
        },
      ],
      autoResolutionMs: 60_000,
    });

    // A transport replay while the reverse RPC is pending must not open a
    // second permission card.
    p.reply(reverseRequest);
    assert.equal(h.events.filter((e) => e.kind === "permission_request").length, 1);

    const beforeResponse = p.written.length;
    const write = p.stdin.write;
    p.stdin.write = () => { throw new Error("EPIPE"); };
    assert.equal(
      h.adapter.sendPermissionResponse(permission.request.requestId, {
        behavior: "allow",
        updatedInput: { answers: { "Which color?": "Blue" } },
      }),
      false,
    );
    assert.equal(h.adapter.waitingForUserInput, true);
    p.stdin.write = write;
    assert.equal(
      h.adapter.sendPermissionResponse(permission.request.requestId, {
        behavior: "allow",
        updatedInput: {
          answers: { "Which color?": "Blue" },
          annotations: { "Which color?": { notes: "not in Codex 0.149 response schema" } },
        },
      }),
      true,
    );
    await waitFor(() => p.written.length === beforeResponse + 1);
    assert.equal(h.adapter.waitingForUserInput, false);
    const cleared = h.events.at(-1);
    assert.ok(cleared?.kind === "turn_status");
    assert.equal(cleared.status, null);
    assert.deepEqual(p.written[beforeResponse] as unknown, {
      jsonrpc: "2.0",
      id: "srv-user-input-1",
      result: { answers: { color: { answers: ["Blue"] } } },
    });

    // Consumed atomically: a late/double browser response cannot write a
    // second JSON-RPC result for the same server request id.
    assert.equal(
      h.adapter.sendPermissionResponse(permission.request.requestId, {
        behavior: "deny",
      }),
      false,
    );
    assert.equal(p.written.length, beforeResponse + 1);

    p.notify("turn/completed", { turn: { id: "turn-1", status: "completed" } });
    await turn.summary;
  });

  test("两个并发 requestUserInput 只在最后一个回答后退出 waiting", async () => {
    const h = makeHarness();
    const turn = beginTurn(h);
    await waitForRequest(h, "turn/start");
    const p = h.proc();
    for (const [id, itemId] of [["srv-a", "ask-a"], ["srv-b", "ask-b"]]) {
      p.reply({
        jsonrpc: "2.0",
        id,
        method: "item/tool/requestUserInput",
        params: {
          threadId: "thr-new-1",
          turnId: "turn-1",
          itemId,
          questions: [{
            id: itemId,
            header: "Confirm",
            question: `${itemId}?`,
            isOther: false,
            isSecret: false,
            options: [{ label: "Yes", description: "Continue." }],
          }],
          autoResolutionMs: 60_000,
        },
      });
    }
    await waitFor(() => h.events.filter((e) => e.kind === "permission_request").length === 2);
    const permissions = h.events.filter((e) => e.kind === "permission_request");
    assert.equal(h.adapter.waitingForUserInput, true);
    assert.equal(h.adapter.sendPermissionResponse(
      permissions[0]!.request.requestId,
      { behavior: "deny" },
    ), true);
    assert.equal(h.adapter.waitingForUserInput, true);
    assert.equal(h.adapter.sendPermissionResponse(
      permissions[1]!.request.requestId,
      { behavior: "deny" },
    ), true);
    assert.equal(h.adapter.waitingForUserInput, false);
    p.notify("turn/completed", { turn: { id: "turn-1", status: "completed" } });
    await turn.summary;
  });

  test("OCV5-177: Codex long human wait resumes both clocks without blessing stale replies", async (t) => {
    const h = makeHarness();
    const turn = beginTurn(h);
    await waitForRequest(h, "turn/start");
    const p = h.proc();
    let now = Date.now();
    t.mock.method(Date, "now", () => now);
    for (const id of ["first", "last"]) {
      p.reply({
        jsonrpc: "2.0", id, method: "item/tool/requestUserInput",
        params: {
          threadId: "thr-new-1", turnId: "turn-1", itemId: id, isBlocking: true,
          questions: [{ id, header: "Plan", question: `${id}?`, isOther: false, isSecret: false }],
        },
      });
    }
    const permissions = h.events.filter((e) => e.kind === "permission_request");
    assert.equal(permissions.length, 2);
    const originalClock = h.adapter.lastActivityAt;
    let activity = 0;
    h.adapter.on("activity", () => activity++);
    now += 31 * 60_000;
    const trips = () => shouldTripIdleWatchdog({
      waitingForUserInput: h.adapter.waitingForUserInput === true,
      idleMs: now - h.adapter.lastActivityAt,
      thresholdMs: IDLE_TIMEOUT_TOOL_MS,
    });
    assert.equal(trips(), false);
    assert.equal(h.adapter.sendPermissionResponse("unknown", { behavior: "deny" }), false);
    const write = p.stdin.write;
    p.stdin.write = () => { throw new Error("EPIPE"); };
    assert.equal(h.adapter.sendPermissionResponse(permissions[0]!.request.requestId, { behavior: "deny" }), false);
    p.stdin.write = write;
    assert.equal(h.adapter.lastActivityAt, originalClock);
    assert.equal(activity, 0, "failed/unknown answers cannot renew the activity backstop");
    assert.equal(h.adapter.waitingForUserInput, true);
    assert.equal(h.adapter.sendPermissionResponse(permissions[0]!.request.requestId, {
      behavior: "allow", updatedInput: { answers: { "first?": "Proceed" } },
    }), true);
    assert.equal(h.adapter.lastActivityAt, now);
    assert.equal(h.adapter.waitingForUserInput, true);
    assert.equal(activity, 1, "existing status message refreshes the 30min backstop");
    assert.deepEqual(p.written.at(-1), {
      jsonrpc: "2.0", id: "first", result: { answers: { first: { answers: ["Proceed"] } } },
    });
    now += 31 * 60_000;
    assert.equal(h.adapter.sendPermissionResponse(permissions[0]!.request.requestId, { behavior: "deny" }), false);
    assert.notEqual(h.adapter.lastActivityAt, now);
    assert.equal(h.adapter.sendPermissionResponse(permissions[1]!.request.requestId, { behavior: "deny" }), true);
    assert.equal(h.adapter.lastActivityAt, now);
    assert.equal(h.adapter.waitingForUserInput, false);
    assert.equal(activity, 2);
    assert.equal(trips(), false, "resume is safe even before the next upstream output");
    now += IDLE_TIMEOUT_TOOL_MS + 1;
    assert.equal(trips(), true, "real silence still triggers watchdog");
    p.notify("turn/completed", { turn: { id: "turn-1", status: "completed" } });
    await turn.summary;
    const closedClock = h.adapter.lastActivityAt;
    now += 60_000;
    assert.equal(h.adapter.sendPermissionResponse(permissions[1]!.request.requestId, { behavior: "allow" }), false);
    assert.equal(h.adapter.lastActivityAt, closedClock, "late reply cannot revive terminal turn");
  });

  test("requestUserInput 0.149 isBlocking 优先级:阻塞忽略 duration,非阻塞保留合法值或默认 60s", async () => {
    const h = makeHarness();
    const turn = beginTurn(h);
    await waitForRequest(h, "turn/start");
    const p = h.proc();
    const question = {
      id: "confirm",
      header: "Confirm",
      question: "Continue?",
      isOther: true,
      isSecret: false,
      options: [{ label: "Yes", description: "Continue." }],
    };

    const requestAndReadInput = async (
      id: string,
      itemId: string,
      extra: Record<string, unknown>,
    ): Promise<Record<string, unknown>> => {
      const permissionCount = h.events.filter((e) => e.kind === "permission_request").length;
      p.reply({
        jsonrpc: "2.0",
        id,
        method: "item/tool/requestUserInput",
        params: {
          threadId: "thr-new-1",
          turnId: "turn-1",
          itemId,
          questions: [question],
          ...extra,
        },
      });
      await waitFor(
        () => h.events.filter((e) => e.kind === "permission_request").length === permissionCount + 1,
      );
      const permission = h.events.filter((e) => e.kind === "permission_request").at(-1);
      assert.ok(permission && permission.kind === "permission_request");
      const input = permission.request.input as Record<string, unknown>;
      const beforeResponse = p.written.length;
      assert.equal(
        h.adapter.sendPermissionResponse(permission.request.requestId, { behavior: "deny" }),
        true,
      );
      await waitFor(() => p.written.length === beforeResponse + 1);
      return input;
    };

    const blocking = await requestAndReadInput("srv-blocking", "ask-blocking", {
      isBlocking: true,
      autoResolutionMs: 120_000,
    });
    assert.equal(Object.prototype.hasOwnProperty.call(blocking, "autoResolutionMs"), false);

    const nonBlockingDefault = await requestAndReadInput("srv-nonblocking-default", "ask-nonblocking-default", {
      isBlocking: false,
    });
    assert.equal(nonBlockingDefault.autoResolutionMs, 60_000);

    const nonBlockingExplicit = await requestAndReadInput("srv-nonblocking-explicit", "ask-nonblocking-explicit", {
      isBlocking: false,
      autoResolutionMs: 180_000,
    });
    assert.equal(nonBlockingExplicit.autoResolutionMs, 180_000);

    p.notify("turn/completed", { turn: { id: "turn-1", status: "completed" } });
    await turn.summary;
  });

  test("requestUserInput 0.149 非布尔 isBlocking / 非法 duration → -32602,不打开 permission", async () => {
    const h = makeHarness();
    const turn = beginTurn(h);
    await waitForRequest(h, "turn/start");
    const p = h.proc();
    const question = {
      id: "confirm",
      header: "Confirm",
      question: "Continue?",
      isOther: true,
      isSecret: false,
      options: [{ label: "Yes", description: "Continue." }],
    };
    const badParams: Array<Record<string, unknown>> = [
      { isBlocking: "false" },
      { isBlocking: false, autoResolutionMs: 30_000 },
      { isBlocking: true, autoResolutionMs: 240_001 },
    ];
    for (const [index, extra] of badParams.entries()) {
      const beforeWritten = p.written.length;
      const beforePermissions = h.events.filter((e) => e.kind === "permission_request").length;
      p.reply({
        jsonrpc: "2.0",
        id: `srv-invalid-${index}`,
        method: "item/tool/requestUserInput",
        params: {
          threadId: "thr-new-1",
          turnId: "turn-1",
          itemId: `ask-invalid-${index}`,
          questions: [question],
          ...extra,
        },
      });
      await waitFor(() => p.written.length === beforeWritten + 1);
      assert.equal(
        ((p.written[beforeWritten] as unknown as { error: { code: number } }).error).code,
        -32602,
      );
      assert.equal(
        h.events.filter((e) => e.kind === "permission_request").length,
        beforePermissions,
      );
    }
    p.notify("turn/completed", { turn: { id: "turn-1", status: "completed" } });
    await turn.summary;
  });

  test("requestUserInput 浏览器拒绝 → schema-valid 空 answers", async () => {
    const h = makeHarness();
    const turn = beginTurn(h);
    await waitForRequest(h, "turn/start");
    const p = h.proc();
    p.reply({
      jsonrpc: "2.0",
      id: 41,
      method: "item/tool/requestUserInput",
      params: {
        threadId: "thr-new-1",
        turnId: "turn-1",
        itemId: "ask-deny",
        questions: [
          {
            id: "confirm",
            header: "Confirm",
            question: "Continue?",
            isOther: true,
            isSecret: false,
            options: [{ label: "Yes", description: "Continue." }],
          },
        ],
        autoResolutionMs: null,
      },
    });
    await waitFor(() => h.events.some((e) => e.kind === "permission_request"));
    const permission = h.events.find((e) => e.kind === "permission_request");
    assert.ok(permission && permission.kind === "permission_request");
    const beforeResponse = p.written.length;
    assert.equal(
      h.adapter.sendPermissionResponse(permission.request.requestId, { behavior: "deny" }),
      true,
    );
    await waitFor(() => p.written.length === beforeResponse + 1);
    assert.deepEqual(p.written[beforeResponse] as unknown, {
      jsonrpc: "2.0",
      id: 41,
      result: { answers: {} },
    });
    p.notify("turn/completed", { turn: { id: "turn-1", status: "completed" } });
    await turn.summary;
  });

  test("requestUserInput 未回答而 turn 结束 → 自动空 answers 且 pending 清零", async () => {
    const h = makeHarness();
    const turn = beginTurn(h);
    await waitForRequest(h, "turn/start");
    const p = h.proc();
    p.reply({
      jsonrpc: "2.0",
      id: "srv-user-input-terminal",
      method: "item/tool/requestUserInput",
      params: {
        threadId: "thr-new-1",
        turnId: "turn-1",
        itemId: "ask-terminal",
        questions: [
          {
            id: "path",
            header: "Path",
            question: "Use this path?",
            isOther: true,
            isSecret: false,
            options: [{ label: "Yes", description: "Use it." }],
          },
        ],
        autoResolutionMs: 60_000,
      },
    });
    await waitFor(() => h.events.some((e) => e.kind === "permission_request"));
    const permission = h.events.find((e) => e.kind === "permission_request");
    assert.ok(permission && permission.kind === "permission_request");
    const beforeTerminal = p.written.length;
    p.notify("turn/completed", { turn: { id: "turn-1", status: "completed" } });
    await turn.summary;
    assert.deepEqual(p.written[beforeTerminal] as unknown, {
      jsonrpc: "2.0",
      id: "srv-user-input-terminal",
      result: { answers: {} },
    });
    assert.equal(
      h.adapter.sendPermissionResponse(permission.request.requestId, { behavior: "allow" }),
      false,
    );
    assert.equal(p.written.length, beforeTerminal + 1);
  });

  test("app-server 崩溃:partial snapshot 保留 + 'exit' crashed + summary isError", async () => {
    const h = makeHarness();
    const turn = beginTurn(h, { requestId: "req-crash" });
    await waitForRequest(h, "turn/start");
    const p = h.proc();
    const tid = { threadId: "thr-new-1", turnId: "turn-1" };
    p.notify("item/reasoning/textDelta", { ...tid, itemId: "r1", delta: "half thought" });
    p.notify("item/agentMessage/delta", { ...tid, itemId: "m1", delta: "partial ans" });
    p.notify("item/started", { ...tid, item: { id: "c9", type: "commandExecution", command: "sleep 999" } });
    p.notify("item/completed", { ...tid, item: { id: "c9", type: "commandExecution", aggregatedOutput: "done-before-crash", exitCode: 0 } });

    // 崩溃前:turn-scoped partial snapshot(crash-flush 数据源)
    const snap = turn.getPartialSnapshot();
    assert.equal(snap.assistantText, "partial ans");
    assert.equal(snap.thinkingText, "half thought");
    assert.equal(snap.completedTools.length, 1);
    assert.equal(snap.completedTools[0].output, "done-before-crash");
    assert.equal(h.adapter.pendingToolCalls, 0);

    p.emit("close", 137, null);
    await waitFor(() => h.exits.length > 0);
    assert.deepEqual(h.exits[0], { code: 137, signal: null, crashed: true });

    // 内核 catch 路径 → 错误终态 summary(partial 文本仍在)+ billing error(无 usage)
    const summary = await turn.summary;
    assert.ok(summary);
    assert.equal(summary.isError, true);
    assert.ok(summary.assistantText.startsWith("partial ans"));
    assert.equal(h.billing.length, 1);
    assert.equal(h.billing[0].status, "error");
    assert.equal(h.billing[0].usage, undefined);
  });

  test("errorKind='auth':codex 401/token 失效错误形状 → auth 分类", async () => {
    const h = makeHarness();
    const turn = beginTurn(h);
    await waitForRequest(h, "turn/start");
    h.proc().notify("turn/completed", {
      turn: { id: "turn-1", status: "failed", error: { message: "HTTP 401 Unauthorized: token is expired" } },
    });
    const summary = await turn.summary;
    assert.ok(summary);
    assert.equal(summary.isError, true);
    assert.equal(summary.errorKind, "auth");
  });

  test("errorKind='other':非 auth 失败", async () => {
    const h = makeHarness();
    const turn = beginTurn(h);
    await waitForRequest(h, "turn/start");
    h.proc().notify("turn/completed", {
      turn: { id: "turn-1", status: "failed", error: { message: "context window exceeded" } },
    });
    const summary = await turn.summary;
    assert.equal(summary?.errorKind, "other");
  });
});

describe("CodexAdapter — billing 侧信道边界", () => {
  test("requestId 缺省 → 不 emit billing(信任 master 只在 codex 路径下发)", async () => {
    const h = makeHarness();
    const turn = beginTurn(h); // no requestId
    await waitForRequest(h, "turn/start");
    h.proc().notify("turn/completed", { turn: { id: "turn-1", status: "completed" } });
    await turn.summary;
    assert.equal(h.billing.length, 0);
  });

  test("rateLimits 快照 piggy-back 到 billing 帧(NaN 拒收)", async () => {
    const h = makeHarness();
    const turnKey = "ab".repeat(32);
    const turn = beginTurn(h, { requestId: "req-rl", turnKey });
    await waitForRequest(h, "turn/start");
    const p = h.proc();
    p.notify("account/rateLimits/updated", {
      rateLimits: {
        primary: { usedPercent: 37, resetsAt: 1_800_000_000, windowDurationMins: 300 },
        secondary: { usedPercent: 12, windowDurationMins: 10080 },
      },
    });
    p.notify("turn/completed", { turn: { id: "turn-1", status: "completed" } });
    await turn.summary;
    assert.equal(h.billing.length, 1);
    assert.equal(h.billing[0].rateLimits?.util5h, 37);
    assert.equal(h.billing[0].rateLimits?.util7d, 12);
    assert.ok(h.billing[0].rateLimits?.reset5h?.startsWith("2027-"));
    assert.equal(h.billing[0].turnKey, turnKey);
  });

  test("buildCodexBillingEvent 纯函数:usage typeof 防御 + stable terminalCode", () => {
    const ev = buildCodexBillingEvent(
      {
        type: "result",
        is_error: true,
        result: "codex turn failed",
        duration_ms: 5,
        usage: { input_tokens: 3, output_tokens: "oops", reasoning_output_tokens: 2 },
        rateLimits: { util5h: Number.NaN, reset5h: "2026-01-01T00:00:00Z" },
      },
      "req-x",
      "oceng-abc",
      "cd".repeat(32),
      {
        mode: "delegate",
        parentTurnKey: "ef".repeat(32),
        parentSessionId: "web-parent-1",
        delegateAgentId: "researcher",
      },
    );
    assert.equal(ev.status, "error");
    assert.equal(ev.terminalCode, "CODEX_ERROR");
    assert.equal(Object.prototype.hasOwnProperty.call(ev, "errorReason"), false);
    assert.deepEqual(ev.usage, { input_tokens: 3, reasoning_output_tokens: 2 });
    assert.deepEqual(ev.rateLimits, { reset5h: "2026-01-01T00:00:00Z" }, "NaN util 必须拒收");
    assert.equal(ev.engineSessionId, "oceng-abc");
    assert.equal(ev.turnKey, "cd".repeat(32));
    assert.equal(ev.parentTurnKey, "ef".repeat(32));
    assert.equal(ev.parentSessionId, "web-parent-1");
    assert.equal(ev.delegateAgentId, "researcher");
  });

  test("classifyCodexErrorKind:lastErrorText(catch 路径无 delta)也参与分类", () => {
    assert.equal(
      classifyCodexErrorKind({ isError: true, assistantText: "" }, "codex app-server: thread/resume -> 401: unauthorized"),
      "auth",
    );
    assert.equal(classifyCodexErrorKind({ isError: true, assistantText: "" }, "boom"), "other");
    assert.equal(classifyCodexErrorKind({ isError: false, assistantText: "" }, null), undefined);
  });
});

describe("CodexAdapter — turn/start 窄路径自动重试(end-to-end)", () => {
  test("首个 turn/start 被拒(capacity JSON-RPC error)→ 退避重试第二次成功:恰好一个 billing + 一个成功 final,且 retrying 状态帧被清除", async () => {
    let turnStarts = 0;
    const h = makeHarness({}, (p, req) => {
      if (req.method === "initialize") p.respondTo(req.id, {});
      else if (req.method === "thread/start") p.respondTo(req.id, { thread: { id: "thr-new-1" } });
      else if (req.method === "thread/resume") p.respondTo(req.id, {});
      else if (req.method === "turn/start") {
        turnStarts++;
        if (turnStarts === 1) {
          // 明确 JSON-RPC application error(容量语义,retryable)。
          p.reply({
            jsonrpc: "2.0",
            id: req.id,
            error: { code: -32010, message: "the model is at capacity, please try again" },
          });
        } else {
          p.respondTo(req.id, { turn: { id: "turn-1", status: "inProgress" } });
          p.notify("turn/completed", { turnId: "turn-1", turn: { id: "turn-1", status: "completed", durationMs: 4 } });
        }
      } else if (req.method === "turn/interrupt") p.respondTo(req.id, {});
    });
    // 退避提速(真机 2000ms → 5ms),不改语义只缩测试时长。
    (h.adapter as unknown as { kernel: { computeRetryDelayMs: (n: number) => number } }).kernel.computeRetryDelayMs =
      () => 5;

    const turn = beginTurn(h, { requestId: "req-retry" });
    const summary = await turn.summary;

    // 重试真的发生:两次 turn/start。
    assert.equal(turnStarts, 2);
    // 恰好一个成功 final(summary),不是 error。
    assert.ok(summary);
    assert.equal(summary.isError, false);
    // 恰好一个 billing 事件(attempt 1 被拒不产 result → 不产 billing)。
    assert.equal(h.billing.length, 1);
    assert.equal(h.billing[0].status, "success");
    // 审计 R9:重试端到端恰好 emit 一个 kind='final' 内容事件 —— 被拒的 attempt 1
    // 不产 result → 不产 final;成功的 attempt 2 产唯一一个。重发不得多发 turn 终态。
    const finalEvents = h.events.filter((e) => e.kind === "final");
    assert.equal(finalEvents.length, 1, `expected exactly one final, got ${JSON.stringify(blockKinds(h.events))}`);
    // 初始执行是 0；第一次额外执行是一帧 retrying(1/5)，随后 null 清除。
    const statusEvents = h.events.filter((e) => e.kind === "turn_status") as Array<{
      kind: "turn_status";
      status: unknown;
    }>;
    assert.equal(statusEvents.length, 2, JSON.stringify(statusEvents));
    assert.deepEqual((statusEvents[0].status as { status: string; retry: { attempt: number; max: number } }).status, "retrying");
    assert.equal(
      (statusEvents[0].status as { retry: { attempt: number; max: number } }).retry.attempt,
      1,
    );
    assert.equal((statusEvents[0].status as { retry: { max: number } }).retry.max, 5);
    assert.equal(statusEvents[1].status, null);
  });
});

// ── Speculative session-open preparation (OCV5-496) ─────────────────────
async function closePreheatHarness(h: Harness): Promise<void> {
  const proc = h.proc();
  const closing = h.adapter.shutdown();
  setImmediate(() => { proc.emit('exit', 0, null); proc.emit('close', 0, null); });
  await closing;
}

describe("CodexAdapter.preheat — fresh volatile thread, zero inference RPC", () => {
  test("fresh thread is prepared once, unannounced until real turn, then reused", async () => {
    const h = makeHarness();
    await Promise.all([h.adapter.preheat(), h.adapter.preheat()]);
    assert.equal(h.spawnCalls.length, 1);
    assert.equal(h.proc().written.filter(r => r.method === "thread/start").length, 1);
    assert.deepEqual(h.sessionIds, []);
    for (const forbidden of ["thread/resume", "turn/start", "thread/compact/start"]) {
      assert.equal(h.proc().written.some(r => r.method === forbidden), false);
    }
    assert.deepEqual(h.billing, []);
    await h.adapter.preheat();
    const turn = beginTurn(h, { requestId: "req-preheat" });
    await waitForRequest(h, "turn/start");
    assert.equal(h.spawnCalls.length, 1);
    assert.equal(h.proc().written.filter(r => r.method === "thread/start").length, 1);
    assert.deepEqual(h.sessionIds, ["thr-new-1"]);
    h.proc().notify("turn/completed", { turn: { id: "turn-1", status: "completed" } });
    await turn.summary;
    await closePreheatHarness(h);
  });
  test("historical thread is not resumed or rewritten by speculative preparation", async () => {
    const h = makeHarness({ resumeSessionId: "historical-thread" });
    await h.adapter.preheat();
    assert.equal(h.proc().written.some(r => r.method === "thread/start" || r.method === "thread/resume"), false);
    assert.deepEqual(h.sessionIds, []);
    await closePreheatHarness(h);
  });
  test("unused shutdown discards volatile thread instead of resuming it later", async () => {
    const h = makeHarness();
    await h.adapter.preheat();
    await closePreheatHarness(h);
    assert.deepEqual(h.sessionIds, []);
    const turn = beginTurn(h);
    await waitForRequest(h, "turn/start");
    assert.equal(h.spawnCalls.length, 2);
    assert.equal(h.proc().written.some(r => r.method === "thread/resume"), false);
    h.proc().notify("turn/completed", { turn: { id: "turn-1", status: "completed" } });
    await turn.summary;
    await closePreheatHarness(h);
  });
  test("submit joins an in-flight fresh thread instead of creating a second one", async () => {
    const h = makeHarness({}, (p, req) => {
      if (req.method === "initialize") p.respondTo(req.id, {});
      else if (req.method === "turn/start") p.respondTo(req.id, { turn: { id: "turn-1" } });
    });
    const warm = h.adapter.preheat();
    const thread = await waitForRequest(h, "thread/start");
    const turn = beginTurn(h);
    await new Promise(r => setImmediate(r));
    assert.equal(h.proc().written.some(r => r.method === "turn/start"), false);
    h.proc().respondTo(thread.id, { thread: { id: "warm-thread" } });
    await warm;
    await waitForRequest(h, "turn/start");
    assert.equal(h.proc().written.filter(r => r.method === "thread/start").length, 1);
    assert.deepEqual(h.sessionIds, ["warm-thread"]);
    h.proc().notify("turn/completed", { turn: { id: "turn-1", status: "completed" } });
    await turn.summary;
    await closePreheatHarness(h);
  });

  test("model change discards silent warm thread before starting the real turn", async () => {
    let threadNo = 0;
    const h = makeHarness({}, (p, req) => {
      if (req.method === "initialize") p.respondTo(req.id, {});
      else if (req.method === "thread/start") p.respondTo(req.id, { thread: { id: `fresh-${++threadNo}` } });
      else if (req.method === "turn/start") p.respondTo(req.id, { turn: { id: "turn-1" } });
    });
    await h.adapter.preheat();
    const old = h.proc();
    // Match live ChildProcess state used by the shutdown signal guard.
    Object.assign(old, { exitCode: null, signalCode: null });
    h.adapter.setModel("gpt-6-luna");
    const turn = beginTurn(h);
    await waitFor(() => old.killed);
    old.emit("exit", 0, null); old.emit("close", 0, null);
    await waitFor(() => h.spawnCalls.length === 2 && h.proc().written.some(r => r.method === "turn/start"));
    const fresh = h.proc().written.find(r => r.method === "thread/start")!;
    assert.equal((fresh.params as Record<string, unknown>).model, "gpt-6-luna");
    assert.equal(h.proc().written.some(r => r.method === "thread/resume"), false);
    assert.deepEqual(h.sessionIds, ["fresh-2"]);
    h.proc().notify("turn/completed", { turn: { id: "turn-1", status: "completed" } });
    await turn.summary;
    await closePreheatHarness(h);
  });
  test("shutdown at completed thread boundary fences late warm state and permits new preheat", async () => {
    const h = makeHarness();
    const kernel = (h.adapter as unknown as { kernel: any }).kernel;
    const original = kernel._startNewThread.bind(kernel);
    let reached = () => {};
    let release = () => {};
    const boundary = new Promise<void>(r => { reached = r; });
    const pause = new Promise<void>(r => { release = r; });
    kernel._startNewThread = async (...args: unknown[]) => {
      await original(...args); reached(); await pause;
    };
    const warm = h.adapter.preheat();
    const rejected = assert.rejects(warm, /CODEX_PREHEAT_STALE/);
    await boundary;
    await closePreheatHarness(h);
    release();
    await rejected;
    assert.equal(kernel.attached, false);
    assert.equal(kernel._preheatedSignature, null);
    assert.deepEqual(h.sessionIds, []);
    kernel._startNewThread = original;
    await h.adapter.preheat();
    assert.equal(h.spawnCalls.length, 2);
    await closePreheatHarness(h);
  });
  test("same authoritative official route preserves the preheated process through the real first turn", async () => {
    const route = () => _buildSafeCodexRouteOverride({
      agent: { id: "main" }, model: "gpt-6.1-sol",
      authority: { canonicalModel: "gpt-6.1-sol", engine: "codex" },
      rawRoute: { kind: "official_oauth" }, officialRelayPort: 18789,
    })!;
    const h = makeHarness({ model: "gpt-6.1-sol" });
    h.adapter.setCodexRoute(route());
    await h.adapter.preheat();
    assert.equal(h.proc().written.some(r => r.method === "turn/start" || r.method === "thread/resume"), false);
    assert.deepEqual(h.sessionIds, []);
    h.adapter.setCodexRoute(route());
    const turn = beginTurn(h);
    await waitForRequest(h, "turn/start");
    assert.equal(h.spawnCalls.length, 1);
    assert.equal(h.proc().written.filter(r => r.method === "thread/start").length, 1);
    h.proc().notify("turn/completed", { turn: { id: "turn-1", status: "completed" } });
    await turn.summary;
    await closePreheatHarness(h);
  });
});

describe("draft preheated thread timing truth", () => {
  for (const warm of [false, true]) {
    test(`thread_ready reports actual volatile claim warm=${warm}`, async (t) => {
      const timing: Array<Record<string, unknown>> = [];
      t.mock.method(codexTimingLog, 'info', (msg: string, fields: Record<string, unknown>) => {
        if (msg === 'codex_turn_timing' && fields?.stage === 'thread_ready') timing.push(fields);
      });
      const h = makeHarness();
      if (warm) {
        await h.adapter.preheat();
        assert.deepEqual(h.proc().written.map(r => r.method), ['initialize', 'thread/start']);
        assert.deepEqual(h.billing, []);
      }
      const turn = beginTurn(h);
      await waitForRequest(h, 'turn/start');
      h.proc().notify('turn/completed', { turn: { id: 'turn-1', status: 'completed' } });
      await turn.summary;
      assert.equal(timing.length, 1);
      assert.equal(timing[0].preheatedThreadClaimed, warm);
      assert.equal(timing[0].attachKind, warm ? 'attached' : 'start');
      assert.ok(Number(timing[0].delegateContextMs) >= 0);
      assert.ok(Number(timing[0].attachMs) >= 0);
      await closePreheatHarness(h);
    });
  }
});

test('draft isolated workspace preheat survives authoritative first-send creation and claims its thread', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'draft-preheat-contract-'));
  const previous = process.env.OPENCLAUDE_DEFAULT_WORKSPACE;
  process.env.OPENCLAUDE_DEFAULT_WORKSPACE = root;
  const h = makeHarness();
  const sm = new SessionManager({ defaults: { model: 'gpt-6.1-sol' },
    gateway: { bind: '127.0.0.1', port: 0, accessToken: '' },
    auth: { mode: 'subscription', claudeCodePath: '' }, sessions: { dbPath: '' },
  } as unknown as OpenClaudeConfig);
  Object.assign(sm, { _saveResumeMap: () => {} });
  const claims: boolean[] = [];
  t.mock.method(codexTimingLog, 'info', (msg: string, fields: Record<string, unknown>) => {
    if (msg === 'codex_turn_timing' && fields?.stage === 'thread_ready') claims.push(fields.preheatedThreadClaimed === true);
  });
  const opts = { sessionKey: 'agent:main:webchat:dm:draft_contract_123', agent: { id: 'main' },
    channel: 'webchat', peerId: 'draft_contract_123', model: 'gpt-6.1-sol',
    workspaceMode: 'isolated_v1' as const, effortLevel: 'high' };
  let actual: Harness | undefined;
  try {
    const warm = await sm.getOrCreate({ ...opts, preheatOnly: true });
    actual = { ...h, adapter: warm.runner as CodexAdapter };
    assert.equal(warm.workspaceCwd, join(root, 'sessions', opts.peerId));
    assert.equal(await sm.preheatRunner(warm), 'started');
    assert.deepEqual(h.proc().written.map(r => r.method), ['initialize', 'thread/start']);
    assert.equal((warm.runner as CodexAdapter).effortLevel, 'high');
    const real = await sm.getOrCreate({ ...opts, userId: 'c:42' });
    assert.equal(real, warm);
    const turn = beginTurn(actual);
    await waitForRequest(actual, 'turn/start');
    assert.equal(h.spawnCalls.length, 1);
    assert.equal(h.proc().written.filter(r => r.method === 'thread/start').length, 1);
    h.proc().notify('turn/completed', { turn: { id: 'turn-1', status: 'completed' } });
    await turn.summary;
    assert.deepEqual(claims, [true]);
  } finally {
    clearUnusedPreheats(sm);
    if (actual && h.spawnCalls.length) await closePreheatHarness(actual);
    if (previous === undefined) Reflect.deleteProperty(process.env, 'OPENCLAUDE_DEFAULT_WORKSPACE');
    else process.env.OPENCLAUDE_DEFAULT_WORKSPACE = previous;
    await rm(root, { recursive: true, force: true });
  }
});

test('native context observations cross the Codex adapter only during their live turn', async () => {
  const h = makeHarness();
  const turn = beginTurn(h);
  await waitForRequest(h, 'turn/start');
  const tokenUsage = { modelContextWindow: 1000, last: { totalTokens: 850, inputTokens: 800, outputTokens: 50 }, total: { totalTokens: 50000, inputTokens: 49000, outputTokens: 1000 } };
  h.proc().notify('thread/tokenUsage/updated', { threadId: 'thr-new-1', turnId: 'turn-1', tokenUsage });
  const item = { id: 'native-compact', type: 'contextCompaction' };
  h.proc().notify('item/started', { threadId: 'thr-new-1', turnId: 'internal-1', item });
  h.proc().notify('item/completed', { threadId: 'thr-new-1', turnId: 'internal-1', item });
  assert.deepEqual(h.events.filter((e) => e.kind === 'context_pressure' || e.kind === 'context_compacted'), [
    { kind: 'context_pressure', pressure: { engine: 'codex', scope: 'native_context', dimension: 'tokens', level: 'warning', usedRatio: 0.85, usedTokens: 850, windowTokens: 1000 } },
    { kind: 'context_compacted', compaction: { engine: 'codex', scope: 'native_context', strategy: 'native_summary', beforeTokens: 850 } },
  ]);
  h.proc().notify('turn/completed', { threadId: 'thr-new-1', turn: { id: 'turn-1', status: 'completed' } });
  await turn.summary;
  const before = h.events.length;
  h.proc().notify('thread/tokenUsage/updated', { threadId: 'thr-new-1', turnId: 'turn-1', tokenUsage });
  assert.equal(h.events.length, before);
});

for (const outcome of ['overflow', 'stop', 'shutdown']) {
  test(`native compact shutdown preserves the first terminal classification and late usage (${outcome})`, { timeout: 10000 }, async () => {
    const cancelled = outcome === 'stop';
    const h = makeHarness();
    const first = beginTurn(h, { requestId: 'native-first' });
    await waitForRequest(h, 'turn/start');
    const tokens = (n: number) => ({ totalTokens: n, inputTokens: n, outputTokens: 0 });
    h.proc().notify('thread/tokenUsage/updated', { threadId: 'thr-new-1', turnId: 'turn-1', tokenUsage: {
      modelContextWindow: 1000, last: tokens(900), total: tokens(1000),
    } });
    h.proc().notify('turn/completed', { threadId: 'thr-new-1', turn: { id: 'turn-1', status: 'completed' } });
    await first.submitted;
    await first.summary;
    h.events.length = 0;
    h.billing.length = 0;
    const p = h.proc() as FakeCodexProc & { exitCode: number | null; signalCode: string | null };
    p.exitCode = null;
    p.signalCode = null;
    p.kill = () => {
      p.killed = true;
      setImmediate(() => {
        p.notify('thread/tokenUsage/updated', { threadId: 'thr-new-1', turnId: 'native-fail', tokenUsage: {
          modelContextWindow: 1000, last: tokens(100), total: tokens(1100),
        } });
        p.emit('close', 0, 'SIGTERM');
      });
    };
    p.onRequest = (req) => {
      if (req.method !== 'thread/compact/start') return;
      p.respondTo(req.id, {});
      p.notify('turn/started', { threadId: 'thr-new-1', turn: { id: 'native-fail', status: 'inProgress' } });
      if (cancelled) setImmediate(() => h.adapter.interrupt());
      else if (outcome === 'shutdown') setImmediate(() => { void h.adapter.shutdown(); });
      else p.notify('turn/completed', { threadId: 'thr-new-1', turn: { id: 'native-fail', status: 'failed', error: { message: 'context window exceeded' } } });
    };
    const next = beginTurn(h, { requestId: 'native-next', input: 'must not be submitted' });
    await next.submitted;
    assert.equal(h.billing.length, 1, JSON.stringify(h.events));
    assert.equal(next.finalized, true, JSON.stringify(h.events));
    const result = await next.summary;
    assert.equal(result?.usage.inputTokens, 100);
    assert.equal(h.billing.length, 1);
    assert.equal(h.billing[0]?.terminalCode, cancelled ? 'USER_CANCELLED' : 'CODEX_ERROR');
    if (outcome === 'overflow') assert.equal(result?.errorClass, 'context_too_long');
    assert.equal(p.written.filter((r) => r.method === 'turn/start').length, 1);
    assert.equal(h.events.filter((e) => e.kind === 'context_compacted').length, 0);
  });
}

describe("OCV5-798 — Codex speed tiers & credit budget", () => {
  test("warm Sol runner sends ultrafast on paid turn and resets omitted /compact turn to default", async () => {
    const h = makeHarness({ model: "gpt-6.2-sol" });
    let signals: string[];
    try {
      h.adapter.setServiceTier("ultrafast", "gpt-6.2-sol");
      const t1 = beginTurn(h, { requestId: "req-warm-uf", serviceTier: "ultrafast" });
      const req1 = await waitForRequest(h, "turn/start");
      assert.equal((req1.params as { serviceTierForTurn?: unknown })?.serviceTierForTurn, "ultrafast");
      const p = h.proc();
      signals = closeOnSignal(p);
      p.notify("turn/completed", { turn: { id: "turn-1", status: "completed", durationMs: 5 } });
      await t1.submitted;
      await t1.summary;

      p.written.length = 0;
      const t2 = beginTurn(h, { requestId: "req-compact", input: "/compact" });
      const req2 = await waitForRequest(h, "turn/start");
      assert.equal((req2.params as { serviceTierForTurn?: unknown })?.serviceTierForTurn, "default");
      assert.equal(h.spawnCalls.length, 1, "warm runner reused for /compact");
      p.notify("turn/completed", { turn: { id: "turn-1", status: "completed", durationMs: 5 } });
      await t2.submitted;
      await t2.summary;
    } finally {
      await h.adapter.shutdown().catch(() => {});
    }
    assert.deepEqual(signals, ["SIGTERM"]);
  });

  test("gpt-6.2-sol Ultrafast 6x triggers creditBudgetFen interrupt", async () => {
    _setPlatformPricingLookupForTests(async () => ({
      inputPerMtok: "100",
      outputPerMtok: "1000",
      cacheReadPerMtok: "10",
      cacheWritePerMtok: "0",
      multiplier: "1.000",
    }));
    _setModelCatalogClientForTests({
      get configured() { return true; },
      async lookupAgentCostMultiplier() { return "1.000"; },
    } as never);
    const h = makeHarness({ model: "gpt-6.2-sol" });
    try {
      h.adapter.setServiceTier("ultrafast", "gpt-6.2-sol");
      const turn = beginTurn(h, { requestId: "req-uf-budget", creditBudgetFen: 600n, serviceTier: "ultrafast" });
      const turnStartReq = await waitForRequest(h, "turn/start");
      assert.equal((turnStartReq.params as { serviceTierForTurn?: unknown })?.serviceTierForTurn, "ultrafast");
      const p = h.proc();
      const signals = closeOnSignal(p);
      const tid = { threadId: "thr-new-1", turnId: "turn-1" };
      // 1M input = 100 fen base × 6 (ultrafast) = 600 fen >= 600 budget -> turn/interrupt
      p.notify("thread/tokenUsage/updated", {
        ...tid,
        tokenUsage: {
          last: { cachedInputTokens: 0, inputTokens: 1_000_000, outputTokens: 0, reasoningOutputTokens: 0, totalTokens: 1_000_000 },
          total: { cachedInputTokens: 0, inputTokens: 1_000_000, outputTokens: 0, reasoningOutputTokens: 0, totalTokens: 1_000_000 },
        },
      });
      await waitForRequest(h, "turn/interrupt");
      p.notify("turn/completed", { turn: { id: "turn-1", status: "interrupted", durationMs: 7 } });
      await turn.submitted;
      const s1 = await turn.summary;
      assert.equal(s1?.errorClass, "insufficient_credits");
      assert.deepEqual(signals, ["SIGTERM"]);
    } finally {
      await h.adapter.shutdown().catch(() => {});
      _setPlatformPricingLookupForTests(null);
      _setModelCatalogClientForTests(null);
    }
  });
});

test("OCV5-1645: pinned Codex execution survives a delayed native ACK; rollback reuses the same runner", async () => {
  const { withTurnStream } = await import("../engine/turnStreamOwner.js");
  const { codexTurnProgram } = await import("../engine/codexTurnProgram.js");
  const { CcbMessageParser } = await import("../ccbMessageParser.js");
  const h = makeHarness({}, (p, req) => {
    if (req.method === "initialize") p.respondTo(req.id, {});
    if (req.method === "thread/start") p.respondTo(req.id, { thread: { id: "thr-new-1" } });
  });
  const calls: string[] = [];
  const owner = makeTotals();
  const hot = await withTurnStream(owner, CcbMessageParser, async () => beginTurn(h, {
    requestId: "new", sessionTotals: owner, input: [
      { type: "text", text: "here" },
      { type: "image", source: { type: "base64", media_type: "image/png", data: "AQ==" } },
    ],
  }), {
    images: urls => { calls.push("images"); return codexTurnProgram.images(urls); },
    complete: attempt => { calls.push("ack"); return codexTurnProgram.complete(attempt); },
  });
  const start = await waitForRequest(h, "turn/start");
  assert.deepEqual(calls, ["images"]);
  assert.ok(JSON.stringify(start.params).includes("data:image/png;base64,AQ=="));
  h.proc().respondTo(start.id, { turn: { id: "t-new" } });
  await waitFor(() => calls.length === 2);
  h.proc().notify("turn/completed", { turn: { id: "t-new", status: "completed" } });
  assert.equal((await hot.summary)?.isError, false);
  const boot = beginTurn(h, { requestId: "boot", sessionTotals: owner });
  const starts = () => h.proc().written.filter(r => r.method === "turn/start");
  await waitFor(() => starts().length === 2);
  h.proc().respondTo(starts()[1]!.id, { turn: { id: "t-boot" } });
  await new Promise<void>(resolve => setImmediate(resolve));
  h.proc().notify("turn/completed", { turn: { id: "t-boot", status: "completed" } });
  assert.equal((await boot.summary)?.isError, false);
  assert.deepEqual(calls, ["images", "ack"]);
  assert.equal(starts().length, 2);
  assert.equal(h.spawnCalls.length, 1);
  assert.deepEqual(h.billing.map(b => b.requestId), ["new", "boot"]);
  assert.equal(owner.turns, 2);
});

test("OCV5-1645: Stop before a hot ACK interrupts that native id exactly once, without a second turn/start", async () => {
  const { withTurnStream } = await import("../engine/turnStreamOwner.js");
  const { codexTurnProgram } = await import("../engine/codexTurnProgram.js");
  const { CcbMessageParser } = await import("../ccbMessageParser.js");
  const h = makeHarness({}, (p, req) => {
    if (req.method === "initialize" || req.method === "turn/interrupt") p.respondTo(req.id, {});
    if (req.method === "thread/start") p.respondTo(req.id, { thread: { id: "thr-new-1" } });
  });
  const owner = makeTotals();
  const turn = await withTurnStream(owner, CcbMessageParser, async () =>
    beginTurn(h, { requestId: "hot-stop", sessionTotals: owner }), codexTurnProgram);
  const start = await waitForRequest(h, "turn/start");
  const p = h.proc();
  closeOnSignal(p);
  assert.equal(h.adapter.interrupt(), true);
  p.respondTo(start.id, { turn: { id: "late-ack" } });
  const stop = await waitForRequest(h, "turn/interrupt");
  assert.deepEqual(stop.params, { threadId: "thr-new-1", turnId: "late-ack" });
  p.notify("turn/completed", { turn: { id: "late-ack", status: "interrupted" } });
  assert.equal((await turn.summary)?.stopReason, "interrupted");
  assert.equal(p.written.filter(r => r.method === "turn/start").length, 1);
  assert.equal(p.written.filter(r => r.method === "turn/interrupt").length, 1);
  assert.deepEqual(h.billing.map(b => b.requestId), ["hot-stop"]);
  assert.equal(h.billing[0]?.terminalCode, "USER_CANCELLED");
});

test("OCV5-1645: a hot attempt drains tool handlers before releasing its owner and rejects malformed ACKs", async () => {
  const { codexTurnProgram } = await import("../engine/codexTurnProgram.js");
  let release!: () => void;
  const tool = new Promise<void>(resolve => { release = resolve; });
  const order: string[] = [];
  const attempt = {
    reply: { turn: { id: "one" } },
    completed: Promise.resolve({ status: "completed" }),
    handlers: new Set([tool]),
    accepted: (id: string) => { order.push(id); },
    drained: () => { order.push("drained"); },
  };
  await assert.rejects(codexTurnProgram.complete({ ...attempt, reply: {} }), /did not return turn.id/);
  const end = codexTurnProgram.complete(attempt);
  await new Promise<void>(resolve => setImmediate(resolve));
  assert.deepEqual(order, ["one"]);
  release();
  assert.equal((await end).turnId, "one");
  assert.deepEqual(order, ["one", "drained"]);
});

test("OCV5-1659: codexTurnProgram bounds handler drain with timeout and still calls drained() on stuck handler", async () => {
  const { CODEX_HANDLER_DRAIN_TIMEOUT_MS, codexTurnProgram } = await import("../engine/codexTurnProgram.js");
  assert.equal(CODEX_HANDLER_DRAIN_TIMEOUT_MS, 15_000);
  const stuck = new Promise<void>(() => {});
  const order: string[] = [];
  const warnings: unknown[][] = [];
  const origWarn = console.warn;
  console.warn = (...args: unknown[]) => { warnings.push(args); };
  try {
    const res = await codexTurnProgram.complete({
      reply: { turn: { id: "stuck-turn" } },
      completed: Promise.resolve({ status: "completed" }),
      handlers: new Set([stuck]),
      drainTimeoutMs: 25,
      accepted: (id: string) => { order.push(id); },
      drained: () => { order.push("drained"); },
    });
    assert.equal(res.turnId, "stuck-turn");
    assert.deepEqual(order, ["stuck-turn", "drained"]);
    assert.ok(warnings.some(args => String(args[0]).includes("handler drain timed out")));
  } finally {
    console.warn = origWarn;
  }
});

test("OCV5-1645: a pinned turn keeps ownership of a second tool completion arriving during drain", async () => {
  const { withTurnStream } = await import("../engine/turnStreamOwner.js");
  const { codexTurnProgram } = await import("../engine/codexTurnProgram.js");
  const { CcbMessageParser } = await import("../ccbMessageParser.js");
  const h = makeHarness();
  const totals = makeTotals();
  const runner = h.adapter["kernel"];
  const handle = runner["handleItemCompleted"].bind(runner);
  const release: Array<() => void> = [];
  // Hold just the async I/O boundary. Real notifications still register and
  // remove the handlers, and the real parser builds both tool results.
  runner["handleItemCompleted"] = async item => {
    await new Promise<void>(resolve => release.push(resolve));
    await handle(item);
  };
  const turn = await withTurnStream(totals, CcbMessageParser, async () =>
    beginTurn(h, { requestId: "draining", sessionTotals: totals }), codexTurnProgram);
  await waitForRequest(h, "turn/start");
  const p = h.proc();
  const tid = { threadId: "thr-new-1", turnId: "turn-1" };
  const finish = (id: string) => p.notify("item/completed", {
    ...tid, item: { id, type: "commandExecution", aggregatedOutput: id, exitCode: 0 },
  });
  try {
    for (const id of ["first", "late"]) {
      p.notify("item/started", { ...tid, item: { id, type: "commandExecution", command: "echo " + id } });
    }
    finish("first");
    p.notify("turn/completed", { threadId: tid.threadId, turn: { id: tid.turnId, status: "completed" } });
    await new Promise<void>(resolve => setImmediate(resolve));
    finish("late");
    assert.equal(release.length, 2);
    release[0]!();
    await new Promise<void>(resolve => setImmediate(resolve));
    assert.equal(h.billing.length, 0, "must not settle while the late tool is still running");
    assert.equal(turn.finalized, false);
    release[1]!();
    const summary = await turn.summary;
    assert.deepEqual(summary?.tools.map(t => t.output), ["first", "late"]);
    assert.equal(h.events.filter(e => e.kind === "tool_result_detected").length, 2);
    assert.deepEqual(h.billing.map(b => b.requestId), ["draining"]);
    assert.equal(totals.turns, 1);
  } finally {
    for (const done of release) done();
  }
});

test("Astra on the personal official route sends only the current inline audio; never exposes it as a tool echo", async () => {
  const old = process.env.OC_SELFHOST_ENGINE_LOCAL_TURNS;
  const model = "gpt-6.3-astra";
  const data = "UklGRiYAAABXQVZFZm10IBAAAAABAAEAgD4AAAB9AAACABAAZGF0YQIAAAAAAA==";
  const route = _buildSafeCodexRouteOverride({
    agent: { id: "main" }, model, authority: { canonicalModel: model, engine: "codex" },
    rawRoute: { kind: "official_oauth" }, officialRelayPort: 18789,
  })!;
  try {
    process.env.OC_SELFHOST_ENGINE_LOCAL_TURNS = "1";
    const h = makeHarness({ model });
    h.adapter.setCodexRoute(route);
    const audio = { type: "audio", source: { type: "base64", media_type: "audio/wav", data } };
    const turn = beginTurn(h, { input: [
      { type: "text", text: "count bursts" }, audio,
      { type: "audio", source: { type: "url", url: "https://example.org/clip.wav" } },
      { type: "localAudio", path: "/private/file.wav" },
      { type: "audio", source: { ...audio.source, media_type: "image/png" } },
      { type: "audio", source: { ...audio.source, data: "not-base64" } },
    ] });
    const req = await waitForRequest(h, "turn/start");
    const wire = (req.params as { input: Array<{ type: string; text?: string; url?: string }> }).input;
    assert.deepEqual(wire.map(b => b.type), ["text", "audio"]);
    assert.equal(wire[0].text, "count bursts");
    assert.deepEqual(wire[1], { type: "audio", url: "data:audio/wav;base64," + data });
    assert.ok(!JSON.stringify(h.spawnCalls).includes(data));
    h.proc().notify("item/completed", { item: { id: "input", type: "userMessage", content: wire } });
    h.proc().notify("turn/completed", { turn: { id: "turn-1", status: "completed" } });
    assert.equal((await turn.summary)?.isError, false);
    assert.ok(!JSON.stringify([h.events, h.billing]).includes(data));
    const follow = beginTurn(h, { input: "A filename or previous upload is not current audio" });
    await waitFor(() => h.proc().written.filter(v => v.method === "turn/start").length === 2);
    const second = h.proc().written.filter(v => v.method === "turn/start")[1]!;
    assert.ok(!JSON.stringify(second.params).includes("data:audio/"));
    h.proc().notify("turn/completed", { turn: { id: "turn-1", status: "completed" } });
    await follow.summary;
    await closePreheatHarness(h);
    for (const control of ["no-route", "commercial", "other-model"]) {
      process.env.OC_SELFHOST_ENGINE_LOCAL_TURNS = control === "commercial" ? "0" : "1";
      const negative = makeHarness({ model: control === "other-model" ? "gpt-6-luna" : model });
      if (control !== "no-route") negative.adapter.setCodexRoute(route);
      const run = beginTurn(negative, { input: [{ type: "text", text: "text only" }, audio] });
      const sent = await waitForRequest(negative, "turn/start");
      assert.ok(!JSON.stringify(sent.params).includes(data), control);
      negative.proc().notify("turn/completed", { turn: { id: "turn-1", status: "completed" } });
      await run.summary;
      await closePreheatHarness(negative);
    }
  } finally {
    if (old === undefined) delete process.env.OC_SELFHOST_ENGINE_LOCAL_TURNS;
    else process.env.OC_SELFHOST_ENGINE_LOCAL_TURNS = old;
  }
});

test("personal studio pins become native skills only for their original eligible turn", async () => {
  const { pinStudioTurn } = await import("../engine/codexStudioInput.js");
  const { getCodexNativeGeneration } = await import("../engine/codexNativeGeneration.js");
  const old = process.env.OC_SELFHOST_ENGINE_LOCAL_TURNS;
  const model = "gpt-6.3-astra";
  const route = _buildSafeCodexRouteOverride({
    agent: { id: "main" }, model, authority: { canonicalModel: model, engine: "codex" },
    rawRoute: { kind: "official_oauth" }, officialRelayPort: 18789,
  })!;
  const text = { type: "text", text: "制作一份可交互原型" };
  const fake = { type: "skill", name: "untrusted", path: "/private/untrusted" };
  pinStudioTurn(text, { generation: getCodexNativeGeneration(), sessionKey: SESSION_KEY, names: ["product-design"] });
  try {
    for (const lane of ["personal", "no-route", "commercial", "read-only"]) {
      process.env.OC_SELFHOST_ENGINE_LOCAL_TURNS = lane === "commercial" ? "0" : "1";
      // Restricted launches must prove compatible runtime and effective config
      // before they are allowed to open a thread.
      const h = makeHarness({ model }, lane === "read-only" ? (p, req) => {
        if (req.method === "initialize") p.respondTo(req.id, { userAgent: "codex-cli/0.180.0" });
        else if (req.method === "config/read") p.respondTo(req.id, { config: { mcp_servers: {} } });
        else if (req.method === "thread/start") p.respondTo(req.id, { thread: { id: "thr-read-only" } });
        else if (req.method === "turn/start") p.respondTo(req.id, { turn: { id: "turn-1", status: "inProgress" } });
      } : undefined);
      if (lane !== "no-route") h.adapter.setCodexRoute(route);
      const first = beginTurn(h, { input: [text, fake], readOnly: lane === "read-only" });
      const req = await waitForRequest(h, "turn/start");
      const wire = (req.params as { input: Array<{ type: string }> }).input;
      assert.deepEqual(wire.filter(b => b.type === "skill"), lane === "personal" ? [{
        type: "skill", name: "product-design:index",
        path: "/home/agent/.codex/plugins/cache/clarvy-studio/product-design/1.0.0/skills/index/SKILL.md",
      }] : [], lane);
      assert.ok(!JSON.stringify(req.params).includes(fake.path));
      h.proc().notify("turn/completed", { turn: { id: "turn-1", status: "completed" } });
      await first.summary;
      if (lane === "personal") {
        const next = beginTurn(h, { input: [{ ...text }] });
        await waitFor(() => h.proc().written.filter(v => v.method === "turn/start").length === 2);
        const second = h.proc().written.filter(v => v.method === "turn/start")[1]!;
        assert.ok(!JSON.stringify(second.params).includes("product-design:index"));
        h.proc().notify("turn/completed", { turn: { id: "turn-1", status: "completed" } });
        await next.summary;
      }
      await closePreheatHarness(h);
    }
  } finally {
    if (old === undefined) delete process.env.OC_SELFHOST_ENGINE_LOCAL_TURNS;
    else process.env.OC_SELFHOST_ENGINE_LOCAL_TURNS = old;
  }
});
