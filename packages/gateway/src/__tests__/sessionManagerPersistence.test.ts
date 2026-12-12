import { MinimalPrivacyRunner } from './fixtures/minimalPrivacyRunner.js'
/**
 * SessionManager pending-persistence tracking unit tests.
 *
 * Validates the durability hooks added for the v3 commercial container→
 * master sink (Codex R2 BLOCK-1 fix):
 *
 *   - `_trackPersistence` adds a Promise to the pending set
 *   - The Promise auto-removes from the set on settle
 *   - `awaitPendingPersistence` resolves only after every tracked
 *     Promise has settled (success or rejection — uses allSettled)
 *   - `awaitPendingPersistence` is a fast no-op when nothing is pending
 *
 * These are the contract gates that `server.ts` _doShutdown relies on:
 * stage 4 calls sessions.shutdownAll() which internally awaits the
 * pending set, and only then is the v3 sink singleton cleared. If this
 * tracking is broken, late handleExit-flush writes during shutdown
 * fall through to the legacy local SQLite path that's empty in v3.
 *
 * Run: npx tsx --test packages/gateway/src/__tests__/sessionManagerPersistence.test.ts
 */

import { describe, test } from "node:test";
import assert from "node:assert/strict";

import {
  RuntimeRecycleDrainingError,
  SessionManager,
  type AgentSession,
} from "../sessionManager.js";
import type { SessionStreamEvent } from "../ccbMessageParser.js";
import { CcbAdapter } from "../engine/ccbAdapter.js";
import type { EngineCreateOpts } from "../engine/registry.js";
import type { SubprocessRunner } from "../subprocessRunner.js";
import type { OpenClaudeConfig } from "@openclaude/storage";
import {
  setV3MasterSinkSingleton,
  type V3MasterSink,
  type V3MasterSinkPayload,
} from "../v3MasterSink.js";

// ─── Fixtures ────────────────────────────────────────────────────────────

/** Minimal OpenClaudeConfig stub. SessionManager constructor only calls
 *  `_loadResumeMap` (filesystem read with existsSync guard), so the rest
 *  of the config is unread for these tests. Cast through unknown to
 *  bypass the full structural type. */
function makeConfigStub(): OpenClaudeConfig {
  return {
    version: 1,
    gateway: { bind: "127.0.0.1", port: 0, accessToken: "" },
    auth: { mode: "subscription", claudeCodePath: "" },
    sessions: { dbPath: "" },
  } as unknown as OpenClaudeConfig;
}

/** Resolvable, controllable promise — useful for asserting that the
 *  awaiter blocks until we say so. */
function deferred<T>(): {
  promise: Promise<T>;
  resolve: (v: T) => void;
  reject: (e: unknown) => void;
} {
  let resolve!: (v: T) => void;
  let reject!: (e: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

type FakeExitInfo = { code: number | null; signal: string | null; crashed: boolean };

class FakeTurnRunner extends MinimalPrivacyRunner {
  lastActivityAt = Date.now();
  submitted: unknown[] = [];
  isRunning = false;
  interruptCalls = 0;
  interruptResult = false;
  consultTurnBinding:
    | { turnKey: string; turnIndex: number; configVersion: string }
    | undefined;

  setConsultTurn(
    binding: { turnKey: string; turnIndex: number; configVersion: string } | undefined,
  ): void {
    this.consultTurnBinding = binding;
  }

  constructor(
    private readonly onSubmit: (runner: FakeTurnRunner, requestId?: string) => void,
  ) {
    super();
  }

  interrupt(): boolean {
    this.interruptCalls += 1;
    return this.interruptResult;
  }

  clearSessionId(): void {}

  async shutdown(): Promise<void> {
    this.isRunning = false
  }

  async waitForOutputDrain(): Promise<void> {}

  async submit(
    textOrBlocks: string | Array<{ type: string; [key: string]: unknown }>,
    requestId?: string,
  ): Promise<void> {
    this.recordBuiltPromptPrivacy(); this.isRunning = true

    this.submitted.push(textOrBlocks);
    this.onSubmit(this, requestId);
  }

  emitExit(info: FakeExitInfo): void {
    this.emit("exit", info);
  }

  emitAssistantText(text: string): void {
    this.emit("message", {
      type: "stream_event",
      event: {
        type: "content_block_delta",
        delta: { type: "text_delta", text },
      },
    });
  }

  emitRawMessage(message: unknown): void {
    this.emit("message", message);
  }

  emitResult(requestId?: string): void {
    this.emit("message", {
      type: "result",
      total_cost_usd: 0.01,
      usage: { input_tokens: 10, output_tokens: 5 },
      ...(requestId ? { requestId } : {}),
    });
  }
}

function makeTurnSession(runner: FakeTurnRunner): AgentSession {
  // M0 engine 适配层:_runOneTurn 消费 EngineAdapter,fake runner 经 CcbAdapter
  // 注入(机械调整 —— 事件驱动与断言语义不变)。
  const adapter = new CcbAdapter(
    {} as EngineCreateOpts,
    runner as unknown as SubprocessRunner,
  );
  return {
    sessionKey: "agent:codex:webchat:dm:unit-peer",
    agentId: "codex",
    channel: "unit",
    peerId: "unit-peer",
    title: "Codex Unit",
    startedAt: Date.now(),
    runner: adapter,
    ccbSessionId: null,
    lock: Promise.resolve(),
    lastUsedAt: 0,
    totalCostUSD: 0,
    totalInputTokens: 0,
    totalOutputTokens: 0,
    totalCacheReadTokens: 0,
    totalCacheCreationTokens: 0,
    turns: 0,
    _lastCcbCumulativeCost: 0,
    toolUseIdToName: new Map(),
    executionTarget: { kind: "local" },
    providerTag: "codex-native",
    agentProvider: "codex-native",
    _currentMessageListener: null,
  } as unknown as AgentSession;
}

async function runPrivateOneTurn(
  sm: SessionManager,
  session: AgentSession,
  events: SessionStreamEvent[],
): Promise<void> {
  await (sm as unknown as {
    _runOneTurn: (
      session: AgentSession,
      input: string,
      onEvent: (e: SessionStreamEvent) => void,
      requestId?: string,
    ) => Promise<void>;
  })._runOneTurn(session, "hello", (e) => events.push(e), "req-unit");
}

// ─── Tests ───────────────────────────────────────────────────────────────

describe("SessionManager pending-persistence tracking", () => {
  test("runtime recycle drain gates direct submit and external turns", async () => {
    const sm = new SessionManager(makeConfigStub());
    const runner = new FakeTurnRunner(() => {});
    const session = makeTurnSession(runner);
    (sm as unknown as { sessions: Map<string, AgentSession> }).sessions.set(session.sessionKey, session);

    assert.deepEqual(sm.armRuntimeRecycleDrain(10_000), { accepted: true, activeTurns: 0 });
    await assert.rejects(
      sm.submit(session, "cron/direct", () => {}),
      RuntimeRecycleDrainingError,
    );
    await assert.rejects(sm.beginExternalTurn(session), RuntimeRecycleDrainingError);
    assert.equal(runner.submitted.length, 0);
  });

  test("runtime recycle drain sees long tool-only/client turns and rolls back", () => {
    const sm = new SessionManager(makeConfigStub());
    const session = makeTurnSession(new FakeTurnRunner(() => {}));
    session._activeTurnCount = 1;
    session._activeClientTurnCount = 1;
    (sm as unknown as { sessions: Map<string, AgentSession> }).sessions.set(session.sessionKey, session);

    assert.deepEqual(sm.armRuntimeRecycleDrain(10_000), { accepted: false, activeTurns: 2 });
    assert.equal(sm.isRuntimeRecycleDraining(), false);
  });

  test("runtime recycle drain expires fail-safe", () => {
    const sm = new SessionManager(makeConfigStub());
    assert.equal(sm.armRuntimeRecycleDrain(1_000).accepted, true);
    assert.equal(sm.isRuntimeRecycleDraining(), true);
    assert.equal(sm.isRuntimeRecycleDraining(Date.now() + 2_000), false);
  });

  test("external turns keep the active abort controller aligned with lock order", async () => {
    const sm = new SessionManager(makeConfigStub());
    const runner = new FakeTurnRunner(() => {});
    const session = makeTurnSession(runner);
    (sm as unknown as { sessions: Map<string, AgentSession> }).sessions.set(session.sessionKey, session);

    const first = await sm.beginExternalTurn(session);
    const secondPromise = sm.beginExternalTurn(session);
    await Promise.resolve();
    assert.equal(session._externalTurnAbort?.signal, first.signal);
    assert.equal(sm.interrupt(session.sessionKey, "user"), true);
    assert.equal(first.signal.aborted, true);

    first.finish("errored");
    const second = await secondPromise;
    assert.equal(second.signal.aborted, false);
    assert.equal(session._externalTurnAbort?.signal, second.signal);
    second.finish("completed");
    assert.equal(session._activeClientTurnCount, 0);
    assert.equal(session._externalTurnAbort, undefined);
  });

  test("user Stop delegates active turns to durable terminal persistence", async () => {
    const sm = new SessionManager(makeConfigStub());
    const runner = new FakeTurnRunner(() => {});
    const session = makeTurnSession(runner);
    const logicalAbort = new AbortController();
    const terminal = deferred<void>();
    const calls: Array<{
      status: string;
      reason: string;
      errorCode: string;
    }> = [];
    session._externalTurnAbort = logicalAbort;
    session._persistActiveTurn = async (status, reason, errorCode) => {
      calls.push({ status, reason, errorCode });
      await terminal.promise;
    };
    (sm as unknown as { sessions: Map<string, AgentSession> }).sessions.set(
      session.sessionKey,
      session,
    );

    assert.equal(sm.interrupt(session.sessionKey, "user"), true);
    assert.equal(logicalAbort.signal.aborted, true);
    assert.deepEqual(calls, [{
      status: "interrupted",
      reason: "本轮已由用户停止。",
      errorCode: "USER_CANCELLED",
    }]);
    assert.equal(
      runner.interruptCalls,
      0,
      "the persistence hook owns cooperative interrupt and fallback shutdown",
    );

    let drained = false;
    const pending = sm.awaitPendingPersistence().then(() => {
      drained = true;
    });
    await new Promise((resolve) => setTimeout(resolve, 10));
    assert.equal(drained, false);
    terminal.resolve();
    await pending;
    assert.equal(drained, true);
  });

  test("unspecified interruption remains system; exact stale browser Stop never aborts the live owner", async () => {
    const sm = new SessionManager(makeConfigStub());
    const session = makeTurnSession(new FakeTurnRunner(() => {}));
    const calls: Array<{ status: string; reason: string; errorCode: string }> = [];
    session._runningClientMessageId = "live-owner";
    session._externalTurnAbort = new AbortController();
    session._persistActiveTurn = async (status, reason, errorCode) => { calls.push({ status, reason, errorCode }); };
    (sm as unknown as { sessions: Map<string, AgentSession> }).sessions.set(session.sessionKey, session);
    assert.equal(sm.interruptClientTurn(session.sessionKey, "stale-owner"), false);
    assert.equal(session._externalTurnAbort.signal.aborted, false);
    assert.deepEqual(calls, []);
    assert.equal(sm.interrupt(session.sessionKey), true);
    await sm.awaitPendingPersistence();
    assert.deepEqual(calls, [{ status: "interrupted", reason: "本轮因系统调度中断。", errorCode: "SYSTEM_INTERRUPT" }]);
  });

  test("user Stop retains the direct runner fallback before the persistence hook exists", () => {
    const sm = new SessionManager(makeConfigStub());
    const runner = new FakeTurnRunner(() => {});
    runner.interruptResult = true;
    const session = makeTurnSession(runner);
    (sm as unknown as { sessions: Map<string, AgentSession> }).sessions.set(
      session.sessionKey,
      session,
    );

    assert.equal(sm.interrupt(session.sessionKey, "user"), true);
    assert.equal(runner.interruptCalls, 1);
  });

  test("queued external turn is injected into the next provider context", async () => {
    const payloads: V3MasterSinkPayload[] = [];
    const queuedSink = {
      persistOrQueue: async (payload: V3MasterSinkPayload) => {
        payloads.push(payload);
        return { ok: false as const, queued: true as const, errorClass: "transient" as const };
      },
      attemptOnce: async () => {},
    } as V3MasterSink;
    setV3MasterSinkSingleton(queuedSink);
    try {
      const sm = new SessionManager(makeConfigStub());
      const runner = new FakeTurnRunner((r) => {
        setImmediate(() => {
          r.emitAssistantText("follow-up");
          r.emitResult("req-next");
        });
      });
      const session = makeTurnSession(runner);
      session.channel = "webchat";
      session.turns = 1;
      (sm as unknown as { sessions: Map<string, AgentSession> }).sessions.set(session.sessionKey, session);

      const guard = await sm.beginExternalTurn(session);
      await assert.rejects(
        sm.recordExternalTurn(session, {
          userText: "把天空圈选区域改成晚霞",
          assistantText: "已完成圈选区域的精确修改。\n\n/api/media/edited.png",
          requestId: "1234567890abcdef1234567890abcdef",
          model: "gpt-image-2",
        }),
        /durably queued but master has not acknowledged/,
        "queued-only persistence must not masquerade as a refresh-visible ACK",
      );
      guard.finish("completed");
      assert.equal(payloads.length, 1);

      await sm.submit(
        session,
        "继续把整体色调调暖",
        () => {},
        undefined,
        undefined,
        "req-next",
        undefined,
        undefined,
        { historicalMessages: [] },
      );
      const submitted = String(runner.submitted.at(-1));
      assert.match(submitted, /把天空圈选区域改成晚霞/);
      assert.match(submitted, /已完成圈选区域的精确修改/);
      assert.match(submitted, /<current_user_message>\n继续把整体色调调暖/);
    } finally {
      setV3MasterSinkSingleton(null);
    }
  });

  test("runner receives every storage-selected semantic row without a 40-row/14k recut", async () => {
    const sm = new SessionManager(makeConfigStub());
    const runner = new FakeTurnRunner((r) => {
      setImmediate(() => {
        r.emitAssistantText("done");
        r.emitResult("req-history-window");
      });
    });
    const session = makeTurnSession(runner);
    session.channel = "webchat";
    session.turns = 1;
    (sm as unknown as { sessions: Map<string, AgentSession> }).sessions.set(session.sessionKey, session);
    const historicalMessages: Array<Record<string, unknown>> = Array.from(
      { length: 48 },
      (_, index) => ({
        id: `selected-${index}`,
        role: index % 2 === 0 ? "user" : "assistant",
        text: `RUNNER_ROW_${index}_${"x".repeat(400)}`,
      }),
    );
    historicalMessages.splice(24, 0, {
      id: "selected-tool",
      role: "tool",
      text: `RUNNER_TOOL_MARKER_${"y".repeat(400)}`,
    });

    await sm.submit(
      session,
      "RUNNER_CURRENT_MESSAGE",
      () => {},
      undefined,
      undefined,
      "req-history-window",
      undefined,
      undefined,
      { historicalMessages },
    );

    const submitted = String(runner.submitted.at(-1));
    assert.ok(submitted.length > 14_000);
    for (let index = 0; index < 48; index++) {
      assert.equal(
        submitted.split(`RUNNER_ROW_${index}_`).length - 1,
        1,
        `selected row ${index} must reach the runner exactly once`,
      );
    }
    assert.equal(submitted.split("RUNNER_TOOL_MARKER_").length - 1, 1);
    assert.equal(submitted.split("RUNNER_CURRENT_MESSAGE").length - 1, 1);
  });

  test("awaitPendingPersistence is a no-op when set is empty", async () => {
    const sm = new SessionManager(makeConfigStub());
    const t0 = Date.now();
    await sm.awaitPendingPersistence();
    // Should resolve essentially immediately. 50ms is loose for CI noise.
    assert.ok(Date.now() - t0 < 50, "should resolve fast on empty set");
  });

  test("_trackPersistence registers and auto-removes on settle", async () => {
    const sm = new SessionManager(makeConfigStub());
    const trackPersistence = (sm as unknown as {
      _trackPersistence: (p: Promise<void>) => void;
      _pendingPersistence: Set<Promise<void>>;
    });

    const d = deferred<void>();
    trackPersistence._trackPersistence(d.promise);
    assert.equal(trackPersistence._pendingPersistence.size, 1);

    d.resolve();
    // .finally microtask + Set.delete — flush the microtask queue.
    await d.promise;
    await Promise.resolve();
    await Promise.resolve();
    assert.equal(trackPersistence._pendingPersistence.size, 0);
  });

  test("_trackPersistence absorbs rejections (set still drains)", async () => {
    const sm = new SessionManager(makeConfigStub());
    const trackPersistence = (sm as unknown as {
      _trackPersistence: (p: Promise<void>) => void;
      _pendingPersistence: Set<Promise<void>>;
    });

    // Pre-rejected promise is fine — `.finally(() => set.delete(p))`
    // still fires, and unhandled-rejection isn't triggered because
    // awaitPendingPersistence uses Promise.allSettled.
    const rejected = Promise.reject(new Error("simulated sink throw"));
    // Swallow the rejection at the source so node:test doesn't see an
    // uncaught rejection from a pre-rejected promise hanging around
    // beyond the test scope. The real `persistServerAuthoredTurn` never
    // rejects; this is just defensive.
    rejected.catch(() => {});

    trackPersistence._trackPersistence(rejected);
    await sm.awaitPendingPersistence();
    assert.equal(trackPersistence._pendingPersistence.size, 0);
  });

  test("awaitPendingPersistence blocks until every tracked promise settles", async () => {
    const sm = new SessionManager(makeConfigStub());
    const trackPersistence = (sm as unknown as {
      _trackPersistence: (p: Promise<void>) => void;
    });

    const a = deferred<void>();
    const b = deferred<void>();
    const c = deferred<void>();
    trackPersistence._trackPersistence(a.promise);
    trackPersistence._trackPersistence(b.promise);
    trackPersistence._trackPersistence(c.promise);

    let resolvedAt = 0;
    const awaiter = sm.awaitPendingPersistence().then(() => {
      resolvedAt = Date.now();
    });

    // Let the event loop spin — awaiter must NOT resolve while any
    // tracked promise is still pending.
    await new Promise((r) => setTimeout(r, 20));
    assert.equal(resolvedAt, 0, "awaiter resolved early");

    a.resolve();
    await new Promise((r) => setTimeout(r, 10));
    assert.equal(resolvedAt, 0, "awaiter resolved with 1/3 pending");

    b.resolve();
    await new Promise((r) => setTimeout(r, 10));
    assert.equal(resolvedAt, 0, "awaiter resolved with 2/3 pending");

    c.resolve();
    await awaiter;
    assert.ok(resolvedAt > 0, "awaiter never resolved");
  });

  test("late-added promise (after first await call) is NOT awaited", async () => {
    // This documents the deliberate snapshot semantics: awaitPendingPersistence
    // takes a snapshot of the set at call time. Promises added AFTER the call
    // are not waited on. This matches the shutdownAll contract — by the time
    // shutdownAll calls awaitPendingPersistence, runner.shutdown() has already
    // resolved (which means handleExit has already fired and registered its
    // flushP synchronously). So no new persist promises can appear after the
    // await snapshot in normal flow.
    const sm = new SessionManager(makeConfigStub());
    const trackPersistence = (sm as unknown as {
      _trackPersistence: (p: Promise<void>) => void;
    });

    const a = deferred<void>();
    trackPersistence._trackPersistence(a.promise);
    a.resolve();
    await sm.awaitPendingPersistence();

    // Now register a NEW pending one and confirm a fresh await waits for it.
    const b = deferred<void>();
    trackPersistence._trackPersistence(b.promise);
    let bResolved = false;
    const second = sm.awaitPendingPersistence().then(() => {
      bResolved = true;
    });
    await new Promise((r) => setTimeout(r, 10));
    assert.equal(bResolved, false);
    b.resolve();
    await second;
    assert.equal(bResolved, true);
  });
});

describe("SessionManager turn-scoped runner exits", () => {
  test("forwards live call usage and freezes it onto its own durable tool card", async () => {
    const payloads: V3MasterSinkPayload[] = [];
    setV3MasterSinkSingleton({
      persistOrQueue: async (payload: V3MasterSinkPayload) => {
        payloads.push(payload);
        return { ok: true as const };
      },
      attemptOnce: async () => {},
    } as V3MasterSink);
    try {
      const sm = new SessionManager(makeConfigStub());
      const events: SessionStreamEvent[] = [];
      const runner = new FakeTurnRunner((r, requestId) => {
        setImmediate(() => {
          r.emitRawMessage({
            type: "stream_event",
            event: {
              type: "message_start",
              message: { usage: { input_tokens: 120_000 } },
            },
          });
          r.emitRawMessage({
            type: "stream_event",
            event: {
              type: "content_block_start",
              index: 0,
              content_block: { type: "tool_use", id: "tool-own-usage", name: "Bash" },
            },
          });
          r.emitRawMessage({
            type: "assistant",
            message: {
              content: [{
                type: "tool_use",
                id: "tool-own-usage",
                name: "Bash",
                input: { command: "pwd" },
              }],
            },
          });
          r.emitRawMessage({
            type: "user",
            message: {
              content: [{
                type: "tool_result",
                tool_use_id: "tool-own-usage",
                content: "/workspace",
              }],
            },
          });
          r.emitRawMessage({
            type: "stream_event",
            event: {
              type: "message_delta",
              usage: { output_tokens: 3_456 },
            },
          });
          r.emitRawMessage({
            type: "stream_event",
            event: { type: "message_stop" },
          });
          r.emitRawMessage({
            type: "result",
            total_cost_usd: 0.01,
            usage: { input_tokens: 120_000, output_tokens: 3_456 },
            ...(requestId ? { requestId } : {}),
          });
        });
      });
      const session = makeTurnSession(runner);
      session.channel = "webchat";

      await runPrivateOneTurn(sm, session, events);
      await sm.awaitPendingPersistence();

      const call = events
        .filter((event): event is Extract<SessionStreamEvent, { kind: "call_usage" }> =>
          event.kind === "call_usage")
        .at(-1)?.call;
      assert.deepEqual(call, {
        callId: "a1-ccb-1",
        targetIds: ["tool-own-usage"],
        usage: {
          totalTokens: 123_456,
          inputTokens: 120_000,
          outputTokens: 3_456,
        },
      });
      assert.deepEqual(payloads.at(-1)?.tools?.[0]?._callUsage, call);
    } finally {
      setV3MasterSinkSingleton(null);
    }
  });

  test("clean lifecycle exit during Codex app-server respawn does not finalize the turn", async () => {
    const sm = new SessionManager(makeConfigStub());
    const events: SessionStreamEvent[] = [];
    const runner = new FakeTurnRunner((r, requestId) => {
      setImmediate(() => {
        r.emitExit({ code: 0, signal: null, crashed: false });
        setImmediate(() => {
          r.emitAssistantText("answer after route respawn");
          r.emitResult(requestId);
        });
      });
    });
    const session = makeTurnSession(runner);

    await runPrivateOneTurn(sm, session, events);

    assert.equal(
      events.some((e) => e.kind === "error"),
      false,
      "code=0/no-signal lifecycle exit must not produce a visible error",
    );
    assert.ok(
      events.some(
        (e) =>
          e.kind === "block" &&
          e.block.kind === "text" &&
          typeof e.block.text === "string" &&
          e.block.text.includes("answer after route respawn"),
      ),
      "assistant text after the respawn should still be parsed",
    );
    assert.ok(events.some((e) => e.kind === "final"), "final event should still arrive");
  });

  test("unexpected signal exit still surfaces the existing child-exit error", async () => {
    const sm = new SessionManager(makeConfigStub());
    const events: SessionStreamEvent[] = [];
    const runner = new FakeTurnRunner((r) => {
      setImmediate(() => {
        r.emitExit({ code: null, signal: "SIGKILL", crashed: false });
      });
    });
    const session = makeTurnSession(runner);

    await runPrivateOneTurn(sm, session, events);

    assert.ok(
      events.some((e) => e.kind === "error" && e.error.includes("SIGKILL")),
      "signal exits must keep the old visible error path",
    );
  });
});

// ── P2 债A — team-card buffer/drain (bufferPendingAgentGroup / drainPendingAgentGroups) ──
describe("SessionManager team-card buffer (P2 债A)", () => {
  function agentGroup(runId: string) {
    return {
      runId,
      agentId: "coding-assistant",
      goal: "子任务",
      status: "ok" as const,
      completedAt: 1_720_000_000_000,
    };
  }

  test("bufferPendingAgentGroup accumulates on the parent session; returns true", () => {
    const sm = new SessionManager(makeConfigStub());
    const session = makeTurnSession(new FakeTurnRunner(() => {}));
    (sm as unknown as { sessions: Map<string, AgentSession> }).sessions.set(
      session.sessionKey,
      session,
    );
    assert.equal(sm.bufferPendingAgentGroup(session.sessionKey, agentGroup("dlg-1")), true);
    assert.equal(sm.bufferPendingAgentGroup(session.sessionKey, agentGroup("dlg-2")), true);
    assert.equal(session._pendingAgentGroups?.length, 2, "parallel delegations accumulate");
    assert.deepEqual(
      session._pendingAgentGroups?.map((e) => e.group.runId),
      ["dlg-1", "dlg-2"],
    );
  });

  test("bufferPendingAgentGroup returns false when parent session is absent (graceful degrade)", () => {
    const sm = new SessionManager(makeConfigStub());
    assert.equal(sm.bufferPendingAgentGroup("agent:main:webchat:dm:gone", agentGroup("dlg-x")), false);
  });

  test("drainPendingAgentGroups take-and-clears (no cross-turn leak)", () => {
    const sm = new SessionManager(makeConfigStub());
    const session = makeTurnSession(new FakeTurnRunner(() => {}));
    (sm as unknown as { sessions: Map<string, AgentSession> }).sessions.set(
      session.sessionKey,
      session,
    );
    assert.equal(sm.bufferPendingAgentGroup(session.sessionKey, agentGroup("dlg-1")), true);
    assert.equal(sm.bufferPendingAgentGroup(session.sessionKey, agentGroup("dlg-2")), true);
    const first = sm.drainPendingAgentGroups(session);
    assert.equal(first.length, 2, "drain returns buffered cards");
    assert.deepEqual(first.map((g) => g.runId), ["dlg-1", "dlg-2"]);
    assert.equal(session._pendingAgentGroups, undefined, "buffer cleared after drain");
    const second = sm.drainPendingAgentGroups(session);
    assert.deepEqual(second, [], "second drain is empty — turn N cards don't leak into turn N+1");
  });

  test("drainPendingAgentGroups returns [] when nothing buffered", () => {
    const sm = new SessionManager(makeConfigStub());
    const session = makeTurnSession(new FakeTurnRunner(() => {}));
    assert.deepEqual(sm.drainPendingAgentGroups(session), []);
  });
});

describe('SessionManager: persisted interrupt origin and exact turn fence', () => {
  test('explicit exact Stop retains turn fence and user reason', () => {
    const manager = Object.create(SessionManager.prototype) as SessionManager
    const seen: Array<[string, string]> = []
    ;(manager as any).sessions = new Map([['agent:main:web', {
      _currentTurnKey: 'a'.repeat(64),
    }]])
    ;(manager as any).interrupt = (key: string, reason: string) => {
      seen.push([key, reason]); return true
    }
    assert.equal(manager.interruptExact('agent:main:web', 'b'.repeat(64)), false)
    assert.equal(manager.interruptExact('agent:main:web', 'a'.repeat(64)), true)
    assert.deepEqual(seen, [['agent:main:web', 'user']])
  })

  test('automatic interrupt persists system origin; browser Stop persists user origin', () => {
    const manager = Object.create(SessionManager.prototype) as SessionManager
    const persisted: Array<[string, string, string]> = []
    ;(manager as any).sessions = new Map([['agent:main:web', {
      _persistActiveTurn: (status: string, text: string, code: string) => {
        persisted.push([status, text, code]); return Promise.resolve()
      }, runner: { interrupt: () => true },
    }]])
    ;(manager as any)._trackPersistence = () => {}
    assert.equal(manager.interrupt('agent:main:web'), true)
    assert.equal(manager.interrupt('agent:main:web', 'user'), true)
    assert.deepEqual(persisted.map((row) => row[2]),
      ['SYSTEM_INTERRUPT', 'USER_CANCELLED'])
  })
})
