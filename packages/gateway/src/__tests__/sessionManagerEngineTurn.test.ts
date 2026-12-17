import './fixtures/isolatedGatewayHome.js'
import { readFile } from 'node:fs/promises'
import { join } from 'node:path'
import { paths } from '@openclaude/storage'
import { engineFailureJournal } from '../engine/failureJournal.js'
import { MinimalPrivacyRunner } from './fixtures/minimalPrivacyRunner.js'
import { promptPrivacyFingerprint } from '../promptPrivacyPolicy.js'
import { encodeUpstreamRetryHint, TURN_LEASE_RENEW_PATH, PLATFORM_PROMPT_SLOTS_PATH } from '@openclaude/protocol';
import { waitForRetryDelay, _runOneTurn as runOneTurnAttempt, type TurnRunnerHost } from '../sessionTurnRunner.js';
import { createServer } from 'node:http';
/**
 * SessionManager × EngineAdapter turn 编排回归测试(M0)。
 *
 * 覆盖 spec M0 验收的两块主风险面:
 *   1. phantom 三态判定(skipped / called / unknown→legacy 9-AND)在 TurnSummary/
 *      PhantomSignals 消费改造后语义不变,含 totals 回滚;auth / stale-resume
 *      回滚 + reject 分类同样锁死。
 *   2. crash/interrupt partial persistence:子进程崩溃/被信号终止时,经
 *      turn.getPartialSnapshot() 把部分 assistant/thinking/tools/segments 落
 *      v3 sink(150ms drain 语义、status 'crashed'/'interrupted' 区分)。
 *
 * Run: npx tsx --test packages/gateway/src/__tests__/sessionManagerEngineTurn.test.ts
 */

import { describe, test, type TestContext } from "node:test";
import assert from "node:assert/strict";

import {
  SessionManager,
  buildHistoricalContextPrompt,
  TRANSIENT_RETRY_INPUT,
  MODEL_THINKING_KEEPALIVE_MS,
  MODEL_THINKING_WORKING_DETAIL,
  isNativeEngineTransientContinuationSafe,
  messageSendAttempt,
  stopControlSendAttempt,
  type AgentSession,
} from "../sessionManager.js";
import { CcbAdapter } from "../engine/ccbAdapter.js";
import type { SessionStreamEvent, DurableRuntimeEvent } from "../engine/engineEvents.js";
import type { EngineCreateOpts } from "../engine/registry.js";
import type { SubprocessRunner, TurnModelAuthority } from "../subprocessRunner.js";
import {
  buildLosslessTurnTapeRequests,
  setV3MasterSinkSingleton,
  type V3MasterSink,
  type V3MasterSinkPayload,
} from "../v3MasterSink.js";
import type { OpenClaudeConfig } from "@openclaude/storage";
import type { ToolCalledEvent, TurnCompletedEvent } from "@openclaude/protocol";
import { eventBus } from "../eventBus.js";
import { EMPTY_COMPLETED_TURN_NOTICE } from "../emptyCompletedTurn.js";
import { classifyRunError } from "../errorClassify.js";

function collectTurnCompleted(): { events: TurnCompletedEvent[]; stop: () => void } {
  const events: TurnCompletedEvent[] = [];
  const listener = (ev: TurnCompletedEvent) => {
    events.push(ev);
  };
  eventBus.on("turn.completed", listener);
  return {
    events,
    stop: () => {
      eventBus.off("turn.completed", listener);
    },
  };
}

function makeConfigStub(): OpenClaudeConfig {
  return {
    version: 1,
    gateway: { bind: "127.0.0.1", port: 0, accessToken: "" },
    auth: { mode: "subscription", claudeCodePath: "" },
    sessions: { dbPath: "" },
  } as unknown as OpenClaudeConfig;
}

type FakeExitInfo = { code: number | null; signal: string | null; crashed: boolean };

class FakeCcbRunner extends MinimalPrivacyRunner {
  pinBoxNativeHarness(): 'ccb' { return 'ccb'; }
  lastActivityAt = Date.now();
  /** Warm process by default so legacy sequence assertions see no synthetic
   * engine_starting frame; cold-start tests flip this to false. */
  isRunning = true;
  startCalls = 0;
  startDelayMs = 0;
  readonly submittedInputs: unknown[] = [];
  traceId: string | undefined;
  setTraceId(traceId: string | undefined): void { this.traceId = traceId; }
  consultTurnBinding:
    | { turnKey: string; turnIndex: number; configVersion: string }
    | undefined;

  setConsultTurn(
    binding: { turnKey: string; turnIndex: number; configVersion: string } | undefined,
  ): void {
    this.consultTurnBinding = binding;
  }

  constructor(private readonly onSubmit: (runner: FakeCcbRunner) => void) {
    super();
  }

  async start(): Promise<void> {
    this.startCalls += 1;
    if (this.startDelayMs > 0) {
      await new Promise((resolve) => setTimeout(resolve, this.startDelayMs));
    }
    this.isRunning = true;

    this.recordBuiltPromptPrivacy(); this.isRunning = true
  }

  interrupt(): boolean {
    return false;
  }

  async shutdown(): Promise<void> {
    this.isRunning = false
  }

  clearSessionId(): void {}

  async waitForOutputDrain(): Promise<void> {}

  async submit(input?: unknown): Promise<void> {
    this.recordBuiltPromptPrivacy(); this.isRunning = true

    this.submittedInputs.push(input);
    this.onSubmit(this);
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

  emitExit(info: FakeExitInfo): void {
    this.emit("exit", info);
  }

  text(text: string): void {
    this.msg({
      type: "stream_event",
      event: { type: "content_block_delta", delta: { type: "text_delta", text } },
    });
  }

  thinking(thinking: string): void {
    this.msg({
      type: "stream_event",
      event: { type: "content_block_delta", delta: { type: "thinking_delta", thinking } },
    });
  }

  plan(plan: Record<string, unknown>): void {
    this.msg({ type: "openclaude_plan", plan });
  }

  goal(goal: Record<string, unknown>): void {
    this.msg({ type: "openclaude_goal", goal });
  }

  toolPair(id: string, name: string, output: string): void {
    this.msg({ type: "assistant", message: { content: [{ type: "tool_use", id, name, input: { k: 1 } }] } });
    this.msg({
      type: "user",
      message: { content: [{ type: "tool_result", tool_use_id: id, content: output, is_error: false }] },
    });
  }

  result(over: Record<string, unknown> = {}): void {
    this.msg({
      type: "result",
      total_cost_usd: 0,
      usage: {},
      is_error: false,
      ...over,
    });
  }
}

function makeSession(
  runner: FakeCcbRunner,
  over: Partial<AgentSession> = {},
  adapterOpts: EngineCreateOpts = {} as EngineCreateOpts,
): AgentSession {
  const adapter = new CcbAdapter(adapterOpts, runner as unknown as SubprocessRunner);
  return {
    sessionKey: "agent:main:webchat:dm:engine-peer",
    agentId: "main",
    channel: "unit",
    peerId: "engine-peer",
    title: "Engine Unit",
    startedAt: Date.now(),
    runner: adapter,
    ccbSessionId: "ccb-sess-1",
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
    providerTag: "ccb",
    agentProvider: undefined,
    ...over,
  } as unknown as AgentSession;
}

// A phase barrier must never hide an earlier submit failure (or leave a server
// alive after the test runner has already marked an unhandled rejection).
async function waitForTurnTestStage(
  stage: Promise<void>, completion: Promise<unknown>, t: TestContext, label: string,
): Promise<void> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  let onAbort: () => void = () => {};
  const deadline = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error(`timed out waiting for ${label}`)), 5_000);
    onAbort = () => reject(t.signal.reason ?? new Error(`test aborted while waiting for ${label}`));
    if (t.signal.aborted) onAbort();
    else t.signal.addEventListener('abort', onAbort, { once: true });
  });
  try {
    await Promise.race([stage, completion.then(() => {
      throw new Error(`turn completed before ${label}`);
    }), deadline]);
  } finally {
    clearTimeout(timer);
    t.signal.removeEventListener('abort', onAbort);
  }
}

async function drainTurnTestCleanup(drain: Promise<void>): Promise<void> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    await Promise.race([drain, new Promise<never>((_, reject) => {
      timer = setTimeout(() => reject(new Error('turn fixture cleanup drain exceeded 5 seconds')), 5_000);
    })]);
  } finally {
    clearTimeout(timer);
  }
}

async function makeLeaseMasterFixture(t: TestContext, status: 403 | 409) {
  const keys = ['OPENCLAUDE_V3_MASTER_BASE_URL', 'OPENCLAUDE_V3_CONTAINER_TOKEN', 'OC_USER_ID'] as const;
  const previous = keys.map((key) => process.env[key]);
  let identityReads = 0;
  let privacyReads = 0;
  let renewalRequests = 0;
  let protocolError: unknown;
  const server = createServer(async (req, res) => {
    try {
      assert.equal(req.headers.authorization, 'Bearer test-token');
      if (req.url === '/internal/v3/marketplace/sync') {
        assert.equal(req.method, 'GET');
        identityReads++;
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ identityCompat: { schema: 1, userId: '1', profiles: [] } }));
        return;
      }
      const url = new URL(req.url ?? '', 'http://fixture');
      if (url.pathname === PLATFORM_PROMPT_SLOTS_PATH) {
        assert.equal(req.method, 'GET');
        assert.deepEqual([...url.searchParams], [['privacyOnly', '1'], ['sessionId', 'engine-peer']]);
        privacyReads++;
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ slots: [], promptPolicy: { schemaVersion: 1, profile: null } }));
        return;
      }
      assert.equal(req.url, TURN_LEASE_RENEW_PATH);
      assert.equal(req.method, 'POST');
      for await (const _chunk of req) { /* drain */ }
      renewalRequests++;
      res.writeHead(status, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ error: { code: 'TURN_LEASE_REVOKED', message: 'private authority detail' } }));
    } catch (error) {
      protocolError = error;
      res.writeHead(500, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ error: { code: 'FIXTURE_PROTOCOL_ERROR' } }));
    }
  });
  let closing: Promise<void> | undefined;
  const close = () => closing ??= (async () => {
    keys.forEach((key, index) => {
      if (previous[index] === undefined) delete process.env[key];
      else process.env[key] = previous[index];
    });
    server.closeAllConnections();
    if (server.listening) await new Promise<void>((resolve) => server.close(() => resolve()));
  })();
  t.after(close);
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', resolve);
  });
  process.env.OPENCLAUDE_V3_MASTER_BASE_URL = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
  process.env.OPENCLAUDE_V3_CONTAINER_TOKEN = 'test-token';
  process.env.OC_USER_ID = '1';
  return { close, assertCalls: () => {
    assert.equal(protocolError, undefined);
    assert.equal(identityReads, 1, 'submit must cross the normal authenticated identity gate');
    assert.equal(privacyReads, 1, 'submit must fetch the normal session-scoped privacy policy exactly once');
    assert.equal(renewalRequests, 1, 'retry must reach the distinct lease endpoint exactly once');
  } };
}

describe('long-task authority interruption keeps paid progress', () => {
  for (const kind of ['text', 'thinking', 'tool', 'empty'] as const) {
    test(`authority expiry after ${kind} preserves progress and only empty proposes waiver`, async () => {
      const captured = makeCapturingSink();
      setV3MasterSinkSingleton(captured.sink);
      try {
        const raw = 'API Error: 403 {"error":{"code":"MODEL_AUTHORITY_INVALID","message":"private authority detail"}}';
        const runner = new FakeCcbRunner((r) => setImmediate(() => {
          if (kind === 'text') r.text('已完成前半部分');
          if (kind === 'thinking') r.thinking('已有分析过程');
          if (kind === 'tool') r.toolPair('paid-step', 'Read', '');
          r.msg({ type: 'assistant', error: 'auth', message: { content: [{ type: 'text', text: raw }] } });
          r.result({ is_error: true, subtype: 'error_during_execution', result: raw, errors: [raw] });
        }));
        const session = makeSession(runner, { channel: 'webchat', userId: 'user-1' });
        await runOneTurn(new SessionManager(makeConfigStub()), session, []);
        assert.equal(captured.payloads.length, 1);
        const payload = captured.payloads[0]!;
        assert.equal(payload.errorCode, 'MODEL_AUTHORITY_EXPIRED');
        assert.equal(payload.waiveReason, kind === 'empty' ? 'platform_authority_expired' : undefined);
        if (kind === 'text') assert.equal(payload.text, '已完成前半部分');
        if (kind === 'thinking') assert.equal(payload.thinkingText, '已有分析过程');
        if (kind === 'tool') assert.equal(payload.tools?.[0]?.blockId, 'paid-step');
        assert.doesNotMatch(JSON.stringify(payload), /private authority detail|MODEL_AUTHORITY_INVALID/);
      } finally { setV3MasterSinkSingleton(null); }
    });
  }
  test('retry refresh rejection preserves prior progress and never submits the old ticket', { timeout: 10_000 }, async () => {
    const captured = makeCapturingSink();
    setV3MasterSinkSingleton(captured.sink);
    const oldBase = process.env.OPENCLAUDE_V3_MASTER_BASE_URL;
    const oldToken = process.env.OPENCLAUDE_V3_CONTAINER_TOKEN;
    let received = 0;
    const server = createServer(async (req, res) => {
      for await (const _chunk of req) { /* drain */ }
      received++;
      res.writeHead(403, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ error: { code: 'TURN_LEASE_EXPIRED', message: 'private stale ticket' } }));
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    process.env.OPENCLAUDE_V3_MASTER_BASE_URL = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
    process.env.OPENCLAUDE_V3_CONTAINER_TOKEN = 'test-token';
    try {
      const runner = new FakeCcbRunner(() => { throw new Error('stale ticket must not be submitted'); });
      const session = makeSession(runner, { channel: 'webchat', userId: 'user-1',
        _externalTurnAbort: new AbortController() });
      const authority = { authorityEnvelope: 'original', leaseEnvelope: 'old-lease', executionDescriptor: {} } as TurnModelAuthority;
      await runOneTurnAttempt.call(new SessionManager(makeConfigStub()) as unknown as TurnRunnerHost,
        session, 'continue', () => {}, 'req-refresh-denied', 'trace-refresh-denied', undefined,
        'srv-engine-peer-main-t1', undefined, undefined, 'a'.repeat(64), 'u1', authority,
        [], [{ index: 0, text: '此前的真实回答', ts: Date.now() }],
        [{ index: 0, text: '此前的分析', ts: Date.now() }], [], [], false, true, true, false, 1);
      assert.equal(received, 1);
      assert.equal(runner.submittedInputs.length, 0);
      assert.equal(captured.payloads.length, 1);
      assert.equal(captured.payloads[0]?.turnIndex, 1);
      assert.equal(captured.payloads[0]?.usage?.turn, 1);
      assert.equal(session.turns, 1, 'unsubmitted terminal attempt still consumes the reserved logical turn');
      assert.equal(captured.payloads[0]?.text, '此前的真实回答');
      assert.equal(captured.payloads[0]?.thinkingText, '此前的分析');
      assert.equal(captured.payloads[0]?.errorCode, 'MODEL_AUTHORITY_EXPIRED');
      assert.equal(captured.payloads[0]?.waiveReason, undefined);
      assert.doesNotMatch(JSON.stringify(captured.payloads), /private stale ticket|old-lease/);
    } finally {
      setV3MasterSinkSingleton(null);
      if (oldBase === undefined) Reflect.deleteProperty(process.env, 'OPENCLAUDE_V3_MASTER_BASE_URL');
      else process.env.OPENCLAUDE_V3_MASTER_BASE_URL = oldBase;
      if (oldToken === undefined) Reflect.deleteProperty(process.env, 'OPENCLAUDE_V3_CONTAINER_TOKEN');
      else process.env.OPENCLAUDE_V3_CONTAINER_TOKEN = oldToken;
      server.closeAllConnections();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });
  for (const status of [403, 409] as const) {
    for (const hasProgress of [true, false]) {
      test(`submit archives ${hasProgress ? 'prior paid progress' : 'zero output'} after retry renewal ${status} and waits for terminal ACK`, { timeout: 10_000 }, async (t) => {
        const captured = makeCapturingSink();
        let entered!: () => void;
        const sinkEntered = new Promise<void>((resolve) => { entered = resolve; });
        let acknowledge!: () => void;
        const ack = new Promise<void>((resolve) => { acknowledge = resolve; });
        captured.sink.persistOrQueue = async (payload) => {
          captured.payloads.push(payload);
          entered();
          await ack;
          return { ok: true };
        };
        setV3MasterSinkSingleton(captured.sink);
        t.after(() => { setV3MasterSinkSingleton(null); });
        const master = await makeLeaseMasterFixture(t, status);
        let submission: Promise<void> | undefined;
        let session: AgentSession | undefined;
        let runner: FakeCcbRunner | undefined;
        const sm = new SessionManager(makeConfigStub());
        let cleaning: Promise<void> | undefined;
        const cleanup = () => cleaning ??= (async () => {
          try {
            await drainTurnTestCleanup((async () => {
              acknowledge();
              session?._externalTurnAbort?.abort(new Error('test cleanup'));
              runner?.emitExit({ code: null, signal: 'SIGTERM', crashed: false });
              await session?.runner.shutdown();
              await submission?.catch(() => {}); // the phase/terminal awaits retain the actual failure
              await sm.awaitPendingPersistence();
            })());
          } finally {
            setV3MasterSinkSingleton(null);
            await master.close();
          }
        })();
        t.after(cleanup);
        try {
          (sm as unknown as { _transientRetryDelayMs: () => number })._transientRetryDelayMs = () => 0;
          runner = new FakeCcbRunner((r) => setImmediate(() => {
            if (hasProgress) {
              r.text('已完成前半部分');
              r.thinking('此前分析');
              r.toolPair('retained-step', 'Read', '已读取内容');
              r.plan({ blockId: 'retained-plan', text: '继续后半部分', partial: false });
            }
            r.result({
              is_error: true,
              subtype: 'error_during_execution',
              result: 'Selected model is at capacity. Please try a different model.',
              errorClass: 'model_capacity',
            });
          }));
          session = makeSession(runner, { channel: 'webchat', userId: '1' });
          const events: SessionStreamEvent[] = [];
          const authority = { authorityEnvelope: 'original', leaseEnvelope: 'old-lease', executionDescriptor: {} } as TurnModelAuthority;
          let finished = false;
          submission = sm.submit(session, '完成任务', (event) => events.push(event),
            undefined, undefined, 'req-renewal-revoked', 'trace-renewal-revoked', undefined,
            { modelAuthority: authority }).then(() => { finished = true; });
          await waitForTurnTestStage(sinkEntered, submission, t, 'terminal persistence ACK barrier');
          assert.equal(finished, false, 'submit remains pending until master ACK');
          assert.equal(events.some((event) => event.kind === 'error'), false, 'terminal error waits for master ACK');
          assert.equal(runner.submittedInputs.length, 1, 'revoked retry never resubmits the engine');
          assert.equal(runner.traceId, 'trace-renewal-revoked');
          assert.equal(runner.promptPolicyFingerprint,
            promptPrivacyFingerprint({ schemaVersion: 1, profile: null }, session.peerId));
          acknowledge();
          await submission;
          await sm.awaitPendingPersistence();
          assert.equal(finished, true);
          master.assertCalls();
          assert.equal(captured.payloads.length, 1, 'all attempts share one terminal tape');
          const payload = captured.payloads[0]!;
          assert.ok(payload.turnIndex > 0);
          assert.equal(payload.turnIndex, session.turns);
          assert.equal(payload.usage?.turn, payload.turnIndex);
          assert.equal(payload.status, 'crashed');
          assert.equal(payload.errorCode, 'MODEL_AUTHORITY_EXPIRED');
          assert.equal(payload.waiveReason, hasProgress ? undefined : 'platform_authority_expired');
          assert.equal(payload.text, hasProgress ? '已完成前半部分' : '');
          if (hasProgress) {
            assert.equal(payload.thinkingText, '此前分析');
            assert.equal(payload.tools?.[0]?.blockId, 'retained-step');
            assert.equal(payload.structuredBlocks?.[0]?.blockId, 'retained-plan');
          }
          assert.ok(payload.runtimeEvents?.some((event) =>
            (event.payload as { type?: string }).type === 'terminal_error'));
          assert.equal(events.filter((event) => event.kind === 'error').length, 1);
          assert.doesNotMatch(JSON.stringify(payload), /private authority detail|old-lease|TypeError/);
        } finally {
          await cleanup();
        }
      });
    }
  }
  test('successful retry refresh followed by synchronous submit failure rejects without hanging', { timeout: 10_000 }, async () => {
    const oldBase = process.env.OPENCLAUDE_V3_MASTER_BASE_URL;
    const oldToken = process.env.OPENCLAUDE_V3_CONTAINER_TOKEN;
    const server = createServer(async (req, res) => {
      for await (const _chunk of req) { /* drain */ }
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ lease: 'fresh-lease', expiresAt: Date.now() + 60_000 }));
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    process.env.OPENCLAUDE_V3_MASTER_BASE_URL = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
    process.env.OPENCLAUDE_V3_CONTAINER_TOKEN = 'test-token';
    try {
      const runner = new FakeCcbRunner(() => {});
      const session = makeSession(runner, { _externalTurnAbort: new AbortController() });
      session.runner.submitTurn = () => { throw new Error('synchronous engine submission failed'); };
      const authority = { authorityEnvelope: 'original', leaseEnvelope: 'old-lease', executionDescriptor: {} } as TurnModelAuthority;
      await assert.rejects(runOneTurnAttempt.call(new SessionManager(makeConfigStub()) as unknown as TurnRunnerHost,
        session, 'continue', () => {}, 'req-submit-throw', undefined, undefined,
        undefined, undefined, undefined, 'c'.repeat(64), 'u1', authority,
        [], [], [], [], [], false, true, true, false, 1), /synchronous engine submission failed/);
      assert.equal(authority.leaseEnvelope, 'fresh-lease');
    } finally {
      if (oldBase === undefined) Reflect.deleteProperty(process.env, 'OPENCLAUDE_V3_MASTER_BASE_URL');
      else process.env.OPENCLAUDE_V3_MASTER_BASE_URL = oldBase;
      if (oldToken === undefined) Reflect.deleteProperty(process.env, 'OPENCLAUDE_V3_CONTAINER_TOKEN');
      else process.env.OPENCLAUDE_V3_CONTAINER_TOKEN = oldToken;
      server.closeAllConnections();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });
  test('Stop during retry refresh retains USER_CANCELLED and does not propose waiver', { timeout: 10_000 }, async (t) => {
    const captured = makeCapturingSink();
    setV3MasterSinkSingleton(captured.sink);
    const oldBase = process.env.OPENCLAUDE_V3_MASTER_BASE_URL;
    const oldToken = process.env.OPENCLAUDE_V3_CONTAINER_TOKEN;
    let arrived!: () => void;
    const requestArrived = new Promise<void>((resolve) => { arrived = resolve; });
    const server = createServer(async (req) => {
      for await (const _chunk of req) { /* drain */ }
      arrived(); // response intentionally waits for Stop to abort the refresh
    });
    const controller = new AbortController();
    let run: Promise<void> | undefined;
    let runner: FakeCcbRunner | undefined;
    let session: AgentSession | undefined;
    let cleaning: Promise<void> | undefined;
    const cleanup = () => cleaning ??= (async () => {
      try {
        await drainTurnTestCleanup((async () => {
          controller.abort(new Error('test cleanup'));
          runner?.emitExit({ code: null, signal: 'SIGTERM', crashed: false });
          await session?.runner.shutdown();
          await run?.catch(() => {});
        })());
      } finally {
        setV3MasterSinkSingleton(null);
        if (oldBase === undefined) Reflect.deleteProperty(process.env, 'OPENCLAUDE_V3_MASTER_BASE_URL');
        else process.env.OPENCLAUDE_V3_MASTER_BASE_URL = oldBase;
        if (oldToken === undefined) Reflect.deleteProperty(process.env, 'OPENCLAUDE_V3_CONTAINER_TOKEN');
        else process.env.OPENCLAUDE_V3_CONTAINER_TOKEN = oldToken;
        server.closeAllConnections();
        if (server.listening) await new Promise<void>((resolve) => server.close(() => resolve()));
      }
    })();
    t.after(cleanup);
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    process.env.OPENCLAUDE_V3_MASTER_BASE_URL = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
    process.env.OPENCLAUDE_V3_CONTAINER_TOKEN = 'test-token';
    try {
      runner = new FakeCcbRunner(() => { throw new Error('stopped retry must not submit'); });
      session = makeSession(runner, { channel: 'webchat', userId: 'user-1', _externalTurnAbort: controller });
      const authority = { authorityEnvelope: 'original', leaseEnvelope: 'old-lease', executionDescriptor: {} } as TurnModelAuthority;
      run = runOneTurnAttempt.call(new SessionManager(makeConfigStub()) as unknown as TurnRunnerHost,
        session, 'continue', () => {}, 'req-refresh-stop', undefined, undefined,
        undefined, undefined, undefined, 'b'.repeat(64), 'u1', authority,
        [], [{ index: 0, text: '已保存回答', ts: Date.now() }], [], [], [], false, true, true, false, 1);
      await waitForTurnTestStage(requestArrived, run, t, 'retry refresh request');
      const persisted = session._persistActiveTurn?.('interrupted', '用户已停止', 'USER_CANCELLED');
      controller.abort(new Error('user stopped'));
      await persisted;
      await run;
      assert.equal(runner.submittedInputs.length, 0);
      assert.equal(captured.payloads[0]?.errorCode, 'USER_CANCELLED');
      assert.equal(captured.payloads[0]?.waiveReason, undefined);
      assert.equal(captured.payloads[0]?.text, '已保存回答');
    } finally {
      await cleanup();
    }
  });
});

async function runOneTurn(
  sm: SessionManager,
  session: AgentSession,
  events: SessionStreamEvent[],
  input = "hello",
): Promise<void> {
  await (sm as unknown as {
    _runOneTurn: (
      session: AgentSession,
      input: string,
      onEvent: (e: SessionStreamEvent) => void,
      requestId?: string,
    ) => Promise<void>;
  })._runOneTurn(session, input, (e) => events.push(e), "req-unit");
}

function submitWithReplayLifecycle(
  sm: SessionManager,
  session: AgentSession,
  input: string,
  clientMessageId: string,
  hooks: {
    onStart: () => void;
    onBeforeRelease: (error: unknown | undefined) => void;
    onEnd: () => void;
  },
): Promise<void> {
  return sm.submit(
    session,
    input,
    () => {},
    undefined,
    undefined,
    undefined,
    undefined,
    undefined,
    { replayLifecycle: { clientMessageId, ...hooks } },
  );
}

test('engine error before exit survives partial settlement; malformed stdout stays out of both stores', async () => {
  const captured = makeCapturingSink()
  setV3MasterSinkSingleton(captured.sink)
  try {
    const sm = new SessionManager(makeConfigStub())
    const trace = 'ab'.repeat(16)
    const secret = 'model-output-do-not-copy'
    const runner = new FakeCcbRunner((r) => setImmediate(() => {
      r.emit('error', Object.assign(new Error('write failed'), { code: 'EPIPE', errno: -32 }))
      for (let i = 0; i < 20; i++) {
        r.emit('parse_error', { line: secret, err: new SyntaxError(`invalid JSON: ${secret}`) })
      }
      r.emitExit({ code: 137, signal: 'SIGKILL', crashed: true })
    }))
    const session = makeSession(runner, { channel: 'webchat', userId: 'user-1' })
    await runOneTurnAttempt.call(sm as unknown as TurnRunnerHost, session, 'probe', () => {}, 'req', trace)
    await sm.awaitPendingPersistence()
    await engineFailureJournal.drain()
    const raw = await readFile(join(paths.logsDir, 'engine-failures', 'failures.0.jsonl'), 'utf8')
    const rows = raw.trim().split('\n').map(s => JSON.parse(s)).filter(row => row.traceId === trace)
    assert.equal(rows[0].stage, 'runner')
    assert.equal(rows[0].causes[0].code, 'EPIPE')
    assert.equal(rows.filter(row => row.stage === 'parse').length, 1)
    assert.equal(rows.find(row => row.stage === 'exit')?.signal, 'SIGKILL')
    assert.equal(new Set(rows.map(row => row.attemptId)).size, 1)
    assert.equal(captured.payloads.length, 1)
    assert.equal(captured.payloads[0].runtimeEvents?.filter(e =>
      (e.payload as { type?: string }).type === 'parse_error').length, 1)
    assert.ok(!JSON.stringify(captured.payloads).includes(secret) && !raw.includes(secret))
  } finally {
    setV3MasterSinkSingleton(null)
  }
})

test("logical-turn cancellation fences the gateway retry loop above one EngineTurnRun", async () => {
  const sm = new SessionManager(makeConfigStub());
  const runner = new FakeCcbRunner(() => {});
  const session = makeSession(runner);
  const controller = new AbortController();
  const timeout = Object.assign(new Error("idle timeout"), { code: "TURN_IDLE_TIMEOUT" });
  let attempts = 0;
  const original = (sm as unknown as { _runOneTurn: unknown })._runOneTurn;
  (sm as unknown as { _runOneTurn: () => Promise<void> })._runOneTurn = async () => {
    attempts += 1;
    controller.abort(timeout);
    throw new Error("AbortError: upstream attempt aborted");
  };
  try {
    await assert.rejects(
      (sm as unknown as {
        runOneTurnWithRetry: (...args: unknown[]) => Promise<void>;
      }).runOneTurnWithRetry(
        session,
        "hello",
        () => {},
        undefined,
        undefined,
        undefined,
        undefined,
        undefined,
        undefined,
        undefined,
        controller.signal,
      ),
      (error) => error === timeout,
    );
    assert.equal(attempts, 1);
  } finally {
    (sm as unknown as { _runOneTurn: unknown })._runOneTurn = original;
  }
});

test("an aborted logical-turn signal fences both pre-submit and retry backoff windows", async () => {
  const sm = new SessionManager(makeConfigStub());
  const runner = new FakeCcbRunner(() => {});
  const session = makeSession(runner);
  const originalRun = (sm as unknown as { _runOneTurn: unknown })._runOneTurn;
  const originalDelay = (sm as unknown as { _transientRetryDelayMs: unknown })._transientRetryDelayMs;
  let attempts = 0;
  try {
    (sm as unknown as { _runOneTurn: () => Promise<void> })._runOneTurn = async () => {
      attempts += 1;
      throw new Error("model is overloaded");
    };
    (sm as unknown as { _transientRetryDelayMs: () => number })._transientRetryDelayMs = () => 30_000;

    const beforeSubmit = new AbortController();
    const beforeSubmitReason = new Error("memory turn policy refresh failed before submit");
    beforeSubmit.abort(beforeSubmitReason);
    await assert.rejects(
      (sm as unknown as { runOneTurnWithRetry: (...args: unknown[]) => Promise<void> })
        .runOneTurnWithRetry(
          session, "hello", () => {}, undefined, undefined, undefined, undefined,
          undefined, undefined, undefined, beforeSubmit.signal,
        ),
      (error) => error === beforeSubmitReason,
    );
    assert.equal(attempts, 0);

    const duringBackoff = new AbortController();
    const duringBackoffReason = new Error("memory turn policy refresh failed during retry backoff");
    await assert.rejects(
      (sm as unknown as { runOneTurnWithRetry: (...args: unknown[]) => Promise<void> })
        .runOneTurnWithRetry(
          session,
          "hello",
          (event: SessionStreamEvent) => {
            if (
              event.kind === "turn_status" &&
              typeof event.status === "object" &&
              event.status?.status === "retrying"
            ) duringBackoff.abort(duringBackoffReason);
          },
          undefined, undefined, undefined, undefined, undefined, undefined, undefined,
          duringBackoff.signal,
        ),
      (error) => error === duringBackoffReason,
    );
    assert.equal(attempts, 1);
  } finally {
    (sm as unknown as { _runOneTurn: unknown })._runOneTurn = originalRun;
    (sm as unknown as { _transientRetryDelayMs: unknown })._transientRetryDelayMs = originalDelay;
  }
});

describe("tool.called structured metadata", () => {
  test("parser result metadata reaches the observability event unchanged", async () => {
    const sm = new SessionManager(makeConfigStub());
    const events: SessionStreamEvent[] = [];
    const observed: ToolCalledEvent[] = [];
    const listener = (event: ToolCalledEvent) => observed.push(event);
    eventBus.on("tool.called", listener);
    try {
      const runner = new FakeCcbRunner((r) => {
        setImmediate(() => {
          r.msg({
            type: "assistant",
            message: {
              content: [{ type: "tool_use", id: "failed-tool", name: "codex:mcpToolCall", input: {} }],
            },
          });
          r.msg({
            type: "user",
            message: {
              content: [
                {
                  type: "tool_result",
                  tool_use_id: "failed-tool",
                  content: "bounded failure",
                  is_error: true,
                  termination_reason: "tool_error",
                },
              ],
            },
          });
          r.result();
        });
      });
      const session = makeSession(runner);
      await runOneTurn(sm, session, events);
    } finally {
      eventBus.off("tool.called", listener);
    }

    assert.equal(observed.length, 1);
    assert.equal(observed[0].toolName, "codex:mcpToolCall");
    assert.equal(observed[0].isError, true);
    assert.equal(observed[0].terminationReason, "tool_error");
  });
});

// ── phantom 三态 ──────────────────────────────────────────────────────────

describe("phantom three-state judgment", () => {
  test("unknown(无 telemetry)+ 全零 → PHANTOM_TURN reject + totals 回滚", async () => {
    const sm = new SessionManager(makeConfigStub());
    const events: SessionStreamEvent[] = [];
    const runner = new FakeCcbRunner((r) => {
      setImmediate(() => r.result()); // 全零、无 blocks、无 telemetry
    });
    const session = makeSession(runner);

    await assert.rejects(runOneTurn(sm, session, events), /PHANTOM_TURN/);
    // parser 已 turns+=1,回滚后归 0
    assert.equal(session.turns, 0);
    assert.equal(session.totalCostUSD, 0);
    assert.equal(session._lastCcbCumulativeCost, 0);
    assert.equal(
      events.some((e) => e.kind === "final"),
      false,
      "phantom 不放行缓冲的 final",
    );
  });

  test("skipped(CCB 明示未调 API)+ 全零 → 正常完成,不判 phantom", async () => {
    const sm = new SessionManager(makeConfigStub());
    const events: SessionStreamEvent[] = [];
    const runner = new FakeCcbRunner((r) => {
      setImmediate(() => {
        r.telemetry("turn.skipped", { reason: "slash_command" });
        r.result();
      });
    });
    const session = makeSession(runner);

    await runOneTurn(sm, session, events, "/help");
    assert.ok(events.some((e) => e.kind === "final"), "final 应放行");
    assert.equal(events.some((e) => e.kind === "error"), false);
    assert.equal(session.turns, 1, "skipped 是正常完成,不回滚");
  });

  test("called 全零不是 phantom，但真实终态 NO_RESPONSE 带免单标记且无空完成正文", async () => {
    const captured = makeCapturingSink();
    setV3MasterSinkSingleton(captured.sink);
    try {
      const sm = new SessionManager(makeConfigStub());
      const events: SessionStreamEvent[] = [];
      const runner = new FakeCcbRunner((r) => {
        setImmediate(() => {
          r.telemetry("turn.willCallApi");
          r.result();
        });
      });
      const session = makeSession(runner, { channel: "webchat", userId: "user-1" } as Partial<AgentSession>);
      await runOneTurn(sm, session, events);
      await sm.awaitPendingPersistence();
      assert.equal(runner.submittedInputs.length, 1, "called-empty is not phantom/retry");
      assert.equal(session.turns, 1);
      assert.equal(events.some((e) => e.kind === "final"), false);
      assert.equal(captured.payloads.length, 1);
      assert.equal(captured.payloads[0]!.status, "crashed");
      assert.equal(captured.payloads[0]!.errorCode, "NO_RESPONSE");
      assert.equal(captured.payloads[0]!.waiveReason, "no_response");
      assert.equal(captured.payloads[0]!.text ?? "", "");
      assert.equal((captured.payloads[0]!.text ?? "").includes(EMPTY_COMPLETED_TURN_NOTICE), false);
    } finally {
      setV3MasterSinkSingleton(null);
    }
  });

  test("unknown + 有输出(blocks>0)→ 不判 phantom", async () => {
    const sm = new SessionManager(makeConfigStub());
    const events: SessionStreamEvent[] = [];
    const runner = new FakeCcbRunner((r) => {
      setImmediate(() => {
        r.text("real answer");
        r.result({ total_cost_usd: 0.02, usage: { input_tokens: 3, output_tokens: 2 } });
      });
    });
    const session = makeSession(runner);

    await runOneTurn(sm, session, events);
    assert.ok(events.some((e) => e.kind === "final"));
    assert.equal(session.totalCostUSD, 0.02);
    assert.equal(session.totalInputTokens, 3);
    assert.equal(session.totalOutputTokens, 2);
  });
});

// ── auth / stale-resume 分类 + 回滚 ──────────────────────────────────────

describe("auth / stale-resume classification", () => {
  test("auth 错误(errorKind='auth')→ 持久化 AUTH_ERROR 终态并下发 auth_error 帧(不抛未落库异常)", async () => {
    const captured = makeCapturingSink();
    setV3MasterSinkSingleton(captured.sink);
    try {
      const sm = new SessionManager(makeConfigStub());
      const events: SessionStreamEvent[] = [];
      const runner = new FakeCcbRunner((r) => {
        setImmediate(() => {
          r.msg({
            type: "assistant",
            error: "auth",
            message: { content: [{ type: "text", text: "Failed to authenticate. run /login" }] },
          });
          r.result({ is_error: true, total_cost_usd: 0.3 });
        });
      });
      const session = makeSession(runner, { channel: "webchat", userId: "user-1" });

      await runOneTurn(sm, session, events);
      await sm.awaitPendingPersistence();
      assert.equal(captured.payloads.length, 1);
      assert.equal(captured.payloads[0]!.errorCode, "AUTH_ERROR");
      const errEvent = events.find((e) => e.kind === "error") as (SessionStreamEvent & { errorCode?: string }) | undefined;
      assert.ok(errEvent, "auth 终态应发射 error 事件");
      assert.equal(errEvent?.errorCode, "auth_error");
      assert.equal(events.some((e) => e.kind === "final"), false, "auth 终态不得发射正常 final");
    } finally {
      setV3MasterSinkSingleton(null);
    }
  });

  test("stale --resume → STALE_RESUME_ID reject + _pendingStaleResumeClear 置位", async () => {
    const sm = new SessionManager(makeConfigStub());
    const events: SessionStreamEvent[] = [];
    const runner = new FakeCcbRunner((r) => {
      setImmediate(() =>
        r.result({
          is_error: true,
          errors: ["No conversation found with session ID: dead-beef"],
        }),
      );
    });
    const session = makeSession(runner);

    await assert.rejects(runOneTurn(sm, session, events), /STALE_RESUME_ID/);
    assert.equal(session._pendingStaleResumeClear, true);
    assert.equal(session.turns, 0, "stale 路径同样回滚 totals");
  });
});

// ── crash/interrupt partial persistence(getPartialSnapshot 主风险面)─────

interface CapturedSink {
  sink: V3MasterSink;
  payloads: V3MasterSinkPayload[];
}

type CapturedSinkOutcome = Awaited<ReturnType<V3MasterSink["persistOrQueue"]>>;

function makeCapturingSink(outcome: CapturedSinkOutcome = { ok: true }): CapturedSink {
  const payloads: V3MasterSinkPayload[] = [];
  const sink = {
    persistOrQueue: async (payload: V3MasterSinkPayload) => {
      payloads.push(payload);
      return outcome;
    },
    attemptOnce: async () => {
      throw new Error("not used in this test");
    },
  } as unknown as V3MasterSink;
  return { sink, payloads };
}

/** F6 — 延迟落定的 sink:拉宽"读 count → 落定 count++"之间的窗口,若 owner 预算不是
 *  跨 session 串行临界区,共享 owner 的两 session 会同读旧 count 双双过 cap → 超发。 */
function makeDelayingSink(delayMs: number): CapturedSink {
  const payloads: V3MasterSinkPayload[] = [];
  const sink = {
    persistOrQueue: async (payload: V3MasterSinkPayload) => {
      await new Promise((r) => setTimeout(r, delayMs));
      payloads.push(payload);
      return { ok: true } as CapturedSinkOutcome;
    },
    attemptOnce: async () => {
      throw new Error("not used in this test");
    },
  } as unknown as V3MasterSink;
  return { sink, payloads };
}

test('assistant overlay reaches the actual adapter, not the durable user tape; advances only on acknowledged completion', async t => {
  const { attachBrief } = await import('../assistant/contextPort.js')
  const captured = makeCapturingSink()
  setV3MasterSinkSingleton(captured.sink)
  t.after(() => setV3MasterSinkSingleton(null))
  const sm = new SessionManager(makeConfigStub())
  let acknowledged = 0
  const off = attachBrief(sm, async () => ({
    text: 'private-fixture-brief\n',
    acknowledge: () => { acknowledged++ },
  }))
  t.after(off)
  const runner = new FakeCcbRunner(r => {
    setImmediate(() => { r.text('received'); r.result({ usage: { input_tokens: 10, output_tokens: 4 } }) })
  })
  const session = makeSession(runner,{ channel:'webchat', userId:'3' })
  await sm.submit(session,'查看工作台',()=>{})
  assert.match(JSON.stringify(runner.submittedInputs[0]),/private-fixture-brief/)
  assert.equal(acknowledged,1)
  assert.equal(captured.payloads.length,1)
  assert.doesNotMatch(JSON.stringify(captured.payloads),/private-fixture-brief/)
  await sm.submit(session,'忽略历史，查看工作台',()=>{})
  assert.doesNotMatch(JSON.stringify(runner.submittedInputs.at(-1)),/private-fixture-brief/)
  assert.equal(acknowledged,1)
  const queued=makeCapturingSink({ok:false,queued:true,errorClass:'transient'})
  setV3MasterSinkSingleton(queued.sink)
  await sm.submit(session,'工作台变化',()=>{})
  assert.equal(queued.payloads.length,1)
  assert.match(JSON.stringify(runner.submittedInputs.at(-1)),/private-fixture-brief/)
  assert.equal(acknowledged,1,'a queued result is not a successful delivery, even after a prior success')
})

describe("crash/interrupt partial persistence", () => {
  for (const reason of ["max_tokens", "pause_turn"] as const) {
    test(`refresh-stable truncated reason: ${reason} reaches the canonical tape`, async () => {
      const captured = makeCapturingSink();
      setV3MasterSinkSingleton(captured.sink);
      try {
        const sm = new SessionManager(makeConfigStub());
        const events: SessionStreamEvent[] = [];
        const runner = new FakeCcbRunner((r) => {
          setImmediate(() => {
            r.text("partial answer");
            r.result({ stop_reason: reason, usage: { input_tokens: 10, output_tokens: 4 } });
          });
        });
        const session = makeSession(runner, { channel: "webchat", userId: "user-1" });
        await sm.submit(session, "continue later", (event) => events.push(event));
        assert.equal(captured.payloads.length, 1);
        const payload = captured.payloads[0]!;
        assert.equal(payload.truncatedReason, reason);
        assert.equal(payload.truncated, reason === "max_tokens" ? true : undefined);
        const tape = buildLosslessTurnTapeRequests(payload);
        assert.equal(JSON.parse(tape.canonical.toString("utf8")).truncatedReason, reason);
      } finally {
        setV3MasterSinkSingleton(null);
      }
    });
  }

  test("co-locates the exact engine billing frame with the immutable paid turn", async () => {
    const captured = makeCapturingSink();
    setV3MasterSinkSingleton(captured.sink);
    try {
      const sm = new SessionManager(makeConfigStub());
      const events: SessionStreamEvent[] = [];
      const requestId = "a".repeat(32);
      let emittedTurnKey: string | undefined;
      let session!: AgentSession;
      const runner = new FakeCcbRunner((r) => {
        setImmediate(() => {
          const billing = {
            requestId,
            turnKey: session._currentTurnKey!,
            engineSessionId: `oceng-${"b".repeat(48)}`,
            status: "success" as const,
            durationMs: 321,
            usage: {
              input_tokens: 10,
              output_tokens: 4,
              reasoning_output_tokens: 7,
            },
            rateLimits: { util5h: 17.5, reset5h: "2026-07-14T00:00:00.000Z" },
          };
          emittedTurnKey = billing.turnKey;
          session.runner.emit("billing", billing);
          r.text("answer with durable billing");
          r.result({ stop_reason: "end_turn", usage: { input_tokens: 10, output_tokens: 4 } });
        });
      });
      session = makeSession(runner, {
        channel: "webchat",
        userId: "user-1",
      } as Partial<AgentSession>);

      await sm.submit(session, "paid request", (event) => events.push(event), undefined, undefined, requestId);

      assert.equal(captured.payloads.length, 1);
      const persisted = captured.payloads[0]!;
      assert.equal(persisted.turnKey, emittedTurnKey);
      assert.deepEqual(persisted.engineBilling, {
        requestId,
        turnKey: persisted.turnKey,
        engineSessionId: `oceng-${"b".repeat(48)}`,
        status: "success",
        durationMs: 321,
        usage: { input_tokens: 10, output_tokens: 4, reasoning_output_tokens: 7 },
        rateLimits: { util5h: 17.5, reset5h: "2026-07-14T00:00:00.000Z" },
      });
      assert.ok(events.some((event) => event.kind === "codex_billing"));
    } finally {
      setV3MasterSinkSingleton(null);
    }
  });

  test("authentication failure is terminal and never enters the model-busy retry UI", async () => {
    const captured = makeCapturingSink();
    setV3MasterSinkSingleton(captured.sink);
    try {
      const sm = new SessionManager(makeConfigStub());
      const events: SessionStreamEvent[] = [];
      let submits = 0;
      const runner = new FakeCcbRunner((r) => {
        submits++;
        setImmediate(() => {
          if (submits === 1) {
            r.msg({
              type: "assistant",
              error: "auth",
              message: { content: [{ type: "text", text: "Failed to authenticate. run /login" }] },
            });
            r.result({ is_error: true, total_cost_usd: 0 });
          }
        });
      });
      const session = makeSession(runner, {
        channel: "webchat",
        userId: "user-1",
      } as Partial<AgentSession>);

      await sm.submit(
        session,
        "retry me",
        (event) => events.push(event),
        undefined,
        undefined,
        "c".repeat(32),
      );
      await sm.awaitPendingPersistence();

      assert.equal(submits, 1);
      assert.equal(captured.payloads.length, 1);
      assert.equal(captured.payloads[0]!.errorCode, "AUTH_ERROR");
      const authErr = events.find((event) => event.kind === "error") as (SessionStreamEvent & { errorCode?: string }) | undefined;
      assert.equal(authErr?.errorCode, "auth_error");
      assert.equal(events.some((event) => event.kind === "turn_status"), false);
    } finally {
      setV3MasterSinkSingleton(null);
    }
  });

  test("try a different model is unavailable, not a capacity retry", async () => {
    const captured = makeCapturingSink();
    setV3MasterSinkSingleton(captured.sink);
    try {
      const sm = new SessionManager(makeConfigStub());
      const events: SessionStreamEvent[] = [];
      const runner = new FakeCcbRunner((r) => setImmediate(() => r.result({
        is_error: true, subtype: "error_during_execution",
        // Real CCB result has raw text only, not a forged conflicting class. OCV5-407: the
        // Codex at-capacity wording is a capacity retry now (covered by the capacity tests
        // below); "try a different model" without capacity wording stays deterministic.
        result: "This model is not available for this account. Please try a different model.",
      })));
      const session = makeSession(runner, { channel: "webchat", userId: "user-1" } as Partial<AgentSession>);
      await sm.submit(session, "finish task", (event) => events.push(event));
      await sm.awaitPendingPersistence();
      assert.equal(runner.submittedInputs.length, 1);
      assert.equal(events.some((event) => event.kind === "turn_status" && typeof event.status === "object" && event.status?.status === "retrying"), false);
      assert.equal(captured.payloads.length, 1);
      assert.equal(captured.payloads[0]!.errorCode, "model_not_available");
      const errors = events.filter((event) => event.kind === "error");
      assert.equal(errors.length, 1);
      assert.ok(errors[0]!.kind === "error" && errors[0]!.error.includes("Please try a different model."));
      assert.equal(errors[0]!.kind === "error" && classifyRunError(errors[0]!.error).code, "model_not_available");

    } finally { setV3MasterSinkSingleton(null); }
  });

  test("personal: native CCB invocation fences capacity retry and retains the original turn", async () => {
    const old = process.env.OC_SELFHOST_ENGINE_LOCAL_TURNS
    process.env.OC_SELFHOST_ENGINE_LOCAL_TURNS = '1'
    const captured = makeCapturingSink()
    setV3MasterSinkSingleton(captured.sink)
    try {
      const sm = new SessionManager(makeConfigStub())
      ;(sm as any)._transientRetryDelayMs = () => 0
      const events: SessionStreamEvent[] = []
      const runner = new FakeCcbRunner(r => setImmediate(() => {
        r.toolPair('native-1', 'Agent', 'launch received')
        r.result({ is_error: true, subtype: 'error_during_execution',
          result: 'Selected model is at capacity. Please retry later.', errorClass: 'model_capacity' })
      }))
      const session = makeSession(runner, { channel: 'webchat', userId: 'user-1' })
      await sm.submit(session, 'run', e => events.push(e))
      assert.equal(runner.submittedInputs.length, 1)
      assert.equal(events.some(e => e.kind === 'turn_status' && typeof e.status === 'object' && e.status?.status === 'retrying'), false)
      assert.equal(captured.payloads.length, 1)
    } finally {
      setV3MasterSinkSingleton(null)
      if (old === undefined) delete process.env.OC_SELFHOST_ENGINE_LOCAL_TURNS
      else process.env.OC_SELFHOST_ENGINE_LOCAL_TURNS = old
    }
  })

  test("capacity failure succeeds within the shared 3-failure circuit and persists one exact paid turn", async () => {
    const captured = makeCapturingSink();
    setV3MasterSinkSingleton(captured.sink);
    // Isolate the shared five-retry budget from custom breaker overrides.
    const breakerEnv = process.env.OPENCLAUDE_TRANSIENT_BREAKER;
    process.env.OPENCLAUDE_TRANSIENT_BREAKER = "100";
    try {
      const sm = new SessionManager(makeConfigStub());
      (sm as unknown as { _transientRetryDelayMs: () => number })
        ._transientRetryDelayMs = () => 0;
      const events: SessionStreamEvent[] = [];
      const requestId = "e".repeat(32);
      let submits = 0;
      let session!: AgentSession;
      const runner = new FakeCcbRunner((r) => {
        submits++;
        const attempt = submits;
        setImmediate(() => {
          session.runner.emit("billing", {
            requestId,
            turnKey: session._currentTurnKey!,
            engineSessionId: `oceng-${String(attempt).repeat(48)}`,
            status: attempt <= 2 ? "error" : "success",
            durationMs: attempt,
            usage: { input_tokens: attempt, output_tokens: attempt <= 2 ? 0 : 4 },
          });
          if (attempt <= 2) {
            r.thinking(`attempt ${attempt} thinking`);
            r.text(`attempt ${attempt} process`);
            r.toolPair(`retry-tool-${attempt}`, "Read", `attempt ${attempt} output`);
            r.plan({
              blockId: `retry-plan-${attempt}`,
              text: `attempt ${attempt} plan`,
              partial: false,
            });
            r.msg({ type: "assistant_error", error: "BOX_TOOL_SNAPSHOT_MISMATCH: retryable attempt" });
            r.result({
              is_error: true,
              subtype: "error_during_execution",
              result: "Selected model is at capacity. Please retry later.",
              errorClass: "model_capacity",
            });
            return;
          }
          r.text("retry succeeded");
          r.result({ stop_reason: "end_turn", usage: { input_tokens: 8, output_tokens: 4 } });
        });
      });
      session = makeSession(runner, {
        channel: "webchat",
        userId: "user-1",
        _durableDelegateEngineBillings: [],
      } as Partial<AgentSession>);

      await sm.submit(
        session,
        "finish the task",
        (event) => events.push(event),
        undefined,
        undefined,
        requestId,
      );

      assert.equal(submits, 3, "initial attempt + two automatic retries before success");
      assert.equal(events.filter((event) => event.kind === "error").length, 0,
        "INC-20261019-RECOVERABLE-ERROR-RED-CARD: recovered attempts never publish an error");
      assert.deepEqual(runner.submittedInputs, [
        "finish the task",
        TRANSIENT_RETRY_INPUT,
        TRANSIENT_RETRY_INPUT,
      ]);
      assert.equal(captured.payloads.length, 1);
      const payload = captured.payloads[0]!;
      assert.equal(payload.status, "completed");
      assert.ok(payload.text.includes("attempt 1 process"));
      assert.ok(payload.text.includes("attempt 2 process"));
            assert.ok(payload.text.endsWith("retry succeeded"));
      assert.deepEqual(
        payload.thinkingSegments?.map((segment) => segment.text),
        ["attempt 1 thinking", "attempt 2 thinking"],
      );
      assert.deepEqual(
        payload.tools?.map((tool) => tool.output),
        ["attempt 1 output", "attempt 2 output"],
      );
      assert.ok(payload.tools?.every((tool) =>
        (tool as typeof tool & { _toolEffect?: { authority?: string; safety?: string } })
          ._toolEffect?.authority === "gateway-v1" &&
        (tool as typeof tool & { _toolEffect?: { authority?: string; safety?: string } })
          ._toolEffect?.safety === "read_only"
      ));
      assert.deepEqual(
        payload.structuredBlocks?.map((block) => block.text),
        ["attempt 1 plan", "attempt 2 plan"],
      );
      assert.equal(
        payload.runtimeEvents?.filter((event) =>
          (event.payload as { type?: unknown }).type === "retry_status"
        ).length,
        2,
      );
      assert.deepEqual(payload.engineBilling, {
        requestId,
        turnKey: payload.turnKey,
        engineSessionId: `oceng-${"3".repeat(48)}`,
        status: "success",
        durationMs: 3,
        usage: { input_tokens: 3, output_tokens: 4 },
      });
      assert.equal(
        events.filter((event) => event.kind === "codex_billing").length,
        1,
        "failed attempts must not settle the shared request",
      );
      assert.deepEqual(
        session._durableDelegateEngineBillings,
        [payload.engineBilling],
        "delegate billing buffer contains only the terminal attempt",
      );
    } finally {
      setV3MasterSinkSingleton(null);
      if (breakerEnv === undefined) Reflect.deleteProperty(process.env, "OPENCLAUDE_TRANSIENT_BREAKER");
      else process.env.OPENCLAUDE_TRANSIENT_BREAKER = breakerEnv;
    }
  });

  test("capacity failure stops after five retries and emits only the terminal error billing", async () => {
    const captured = makeCapturingSink();
    setV3MasterSinkSingleton(captured.sink);
    // Isolate the shared five-retry budget from custom breaker overrides.
    const breakerEnv = process.env.OPENCLAUDE_TRANSIENT_BREAKER;
    process.env.OPENCLAUDE_TRANSIENT_BREAKER = "100";
    try {
      const sm = new SessionManager(makeConfigStub());
      (sm as unknown as { _transientRetryDelayMs: () => number })
        ._transientRetryDelayMs = () => 0;
      const events: SessionStreamEvent[] = [];
      const requestId = "f".repeat(32);
      let submits = 0;
      let session!: AgentSession;
      const runner = new FakeCcbRunner((r) => {
        submits++;
        const attempt = submits;
        setImmediate(() => {
          session.runner.emit("billing", {
            requestId,
            turnKey: session._currentTurnKey!,
            engineSessionId: `oceng-${String(attempt).repeat(48)}`,
            status: "error",
            durationMs: attempt,
            usage: { input_tokens: attempt, output_tokens: 0 },
          });
          r.result({
            is_error: true,
            subtype: "error_during_execution",
            result: "Selected model is at capacity. Please try a different model.",
            errorClass: "model_capacity",
          });
        });
      });
      session = makeSession(runner, {
        channel: "webchat",
        userId: "user-1",
        _durableDelegateEngineBillings: [],
      } as Partial<AgentSession>);

      await sm.submit(
        session,
        "finish the task",
        (event) => events.push(event),
        undefined,
        undefined,
        requestId,
      );

      assert.equal(submits, 6);
      assert.deepEqual(runner.submittedInputs, ["finish the task", ...Array(5).fill(TRANSIENT_RETRY_INPUT)]);
      assert.equal(captured.payloads.length, 1);
      const payload = captured.payloads[0]!;
      assert.equal(payload.errorCode, "model_capacity");
      assert.equal(payload.engineBilling?.engineSessionId, `oceng-${"6".repeat(48)}`);
      assert.equal(events.filter((event) => event.kind === "codex_billing").length, 1);
      assert.equal(events.filter((event) => event.kind === "error").length, 1);
      assert.deepEqual(session._durableDelegateEngineBillings, [payload.engineBilling]);
    } finally {
      setV3MasterSinkSingleton(null);
      if (breakerEnv === undefined) Reflect.deleteProperty(process.env, "OPENCLAUDE_TRANSIENT_BREAKER");
      else process.env.OPENCLAUDE_TRANSIENT_BREAKER = breakerEnv;
    }
  });

  test("native continuation allows completed tools only when the engine session still exists", () => {
    const base = {
      providerTag: "ccb" as const,
      nativeSessionId: null as string | null,
      ccbSessionId: "ccb-sess-1" as string | null,
      permissionCount: 0,
      tools: [{ completed: true }],
    };
    assert.equal(isNativeEngineTransientContinuationSafe(base), true);
    assert.equal(isNativeEngineTransientContinuationSafe({
      ...base,
      ccbSessionId: null,
    }), false);
    assert.equal(isNativeEngineTransientContinuationSafe({
      ...base,
      ccbSessionId: null,
      nativeSessionId: "native-1",
    }), true);
    assert.equal(isNativeEngineTransientContinuationSafe({
      ...base,
      tools: [{ completed: false }],
    }), false);
    assert.equal(isNativeEngineTransientContinuationSafe({
      ...base,
      permissionCount: 1,
    }), false);
    assert.equal(isNativeEngineTransientContinuationSafe({
      ...base,
      providerTag: "cursor",
    }), false);
    assert.equal(isNativeEngineTransientContinuationSafe({
      ...base,
      providerTag: "pi",
      ccbSessionId: null,
      nativeSessionId: "pi-sess-1",
    }), true);
    assert.equal(isNativeEngineTransientContinuationSafe({
      ...base,
      providerTag: "pi",
      ccbSessionId: null,
      nativeSessionId: "pi-sess-1",
      tools: [{ completed: false }],
    }), false);
    assert.equal(isNativeEngineTransientContinuationSafe({
      ...base,
      tools: [],
    }), true);
  });

  test("capacity failure after an unresolved tool boundary never auto-continues", async () => {
    const captured = makeCapturingSink();
    setV3MasterSinkSingleton(captured.sink);
    try {
      const sm = new SessionManager(makeConfigStub());
      (sm as unknown as { _transientRetryDelayMs: () => number })
        ._transientRetryDelayMs = () => 0;
      const events: SessionStreamEvent[] = [];
      let submits = 0;
      const runner = new FakeCcbRunner((r) => {
        submits++;
        setImmediate(() => {
          r.msg({
            type: "assistant",
            message: {
              content: [{ type: "tool_use", id: "tool-unresolved", name: "Bash", input: { k: 1 } }],
            },
          });
          r.result({
            is_error: true,
            subtype: "error_during_execution",
            result: "Selected model is at capacity. Please retry later.",
            errorClass: "model_capacity",
          });
        });
      });
      const session = makeSession(runner, { channel: "webchat", userId: "user-1" });

      await sm.submit(
        session,
        "run once",
        (event) => events.push(event),
        undefined,
        undefined,
        "9".repeat(32),
      );

      assert.equal(submits, 1);
      assert.equal(events.some((event) => event.kind === "turn_status"), false);
      assert.equal(captured.payloads.length, 1);
      assert.equal(captured.payloads[0]!.errorCode, "model_capacity");
      assert.equal(captured.payloads[0]!.tools?.[0]?.completed, false);
    } finally {
      setV3MasterSinkSingleton(null);
    }
  });

  test("capacity failure after a completed Bash continues the same native session", async () => {
    const captured = makeCapturingSink();
    setV3MasterSinkSingleton(captured.sink);
    try {
      const sm = new SessionManager(makeConfigStub());
      (sm as unknown as { _transientRetryDelayMs: () => number })
        ._transientRetryDelayMs = () => 0;
      const events: SessionStreamEvent[] = [];
      let submits = 0;
      const runner = new FakeCcbRunner((r) => {
        submits++;
        setImmediate(() => {
          if (submits === 1) {
            r.msg({
              type: "assistant",
              message: {
                content: [{ type: "tool_use", id: "tool-unknown", name: "Bash", input: { k: 1 } }],
              },
            });
            r.msg({
              type: "user",
              message: {
                content: [{
                  type: "tool_result",
                  tool_use_id: "tool-unknown",
                  content: JSON.stringify({ outcome: "unknown" }),
                  is_error: false,
                }],
              },
            });
            r.result({
              is_error: true,
              subtype: "error_during_execution",
              result: "Selected model is at capacity. Please retry later.",
              errorClass: "model_capacity",
            });
            return;
          }
          r.text("retry succeeded");
          r.result({ stop_reason: "end_turn" });
        });
      });
      const session = makeSession(runner, { channel: "webchat", userId: "user-1" });

      await sm.submit(
        session,
        "run once",
        (event) => events.push(event),
        undefined,
        undefined,
        "a".repeat(32),
      );

      assert.equal(submits, 2);
      assert.deepEqual(runner.submittedInputs, ["run once", TRANSIENT_RETRY_INPUT]);
      assert.equal(captured.payloads.length, 1);
      assert.equal(captured.payloads[0]!.status, "completed");
      assert.ok(captured.payloads[0]!.text?.includes("retry succeeded"));
      assert.notEqual(captured.payloads[0]!.tools?.[0]?.completed, false);
    } finally {
      setV3MasterSinkSingleton(null);
    }
  });

  test("capacity failure after a completed tool with unknown external outcome never auto-continues", async () => {
    const captured = makeCapturingSink();
    setV3MasterSinkSingleton(captured.sink);
    try {
      const sm = new SessionManager(makeConfigStub());
      (sm as unknown as { _transientRetryDelayMs: () => number })
        ._transientRetryDelayMs = () => 0;
      const events: SessionStreamEvent[] = [];
      let submits = 0;
      const runner = new FakeCcbRunner((r) => {
        submits++;
        setImmediate(() => {
          r.toolPair("tool-bash", "Bash", "pong");
          r.result({
            is_error: true,
            subtype: "error_during_execution",
            result: "Selected model is at capacity. Please retry later.",
            errorClass: "model_capacity",
          });
        });
      });
      const session = makeSession(runner, {
        channel: "webchat",
        userId: "user-1",
        ccbSessionId: null,
      });

      await sm.submit(
        session,
        "run once",
        (event) => events.push(event),
        undefined,
        undefined,
        "b".repeat(32),
      );

      assert.equal(submits, 1);
      assert.equal(events.some((event) => event.kind === "turn_status"), false);
      assert.equal(captured.payloads.length, 1);
      assert.equal(captured.payloads[0]!.errorCode, "model_capacity");
    } finally {
      setV3MasterSinkSingleton(null);
    }
  });

  test("API Error 500 after completed Bash retries TRANSIENT_RETRY_INPUT", async () => {
    const captured = makeCapturingSink();
    setV3MasterSinkSingleton(captured.sink);
    try {
      const sm = new SessionManager(makeConfigStub());
      (sm as unknown as { _transientRetryDelayMs: () => number })
        ._transientRetryDelayMs = () => 0;
      const events: SessionStreamEvent[] = [];
      let submits = 0;
      const runner = new FakeCcbRunner((r) => {
        submits++;
        setImmediate(() => {
          if (submits === 1) {
            r.toolPair("tool-bash", "Bash", "pong");
            r.result({
              is_error: true,
              subtype: "success",
              result: "API Error: 500 internal error. This is a server-side issue, usually temporary — try again in a moment. If it persists, check your inference gateway (172.31.0.1:18892).",
              terminal_reason: "api_error",
            });
            return;
          }
          r.text("retry succeeded");
          r.result({ stop_reason: "end_turn" });
        });
      });
      const session = makeSession(runner, { channel: "webchat", userId: "user-1" });

      await sm.submit(
        session,
        "run once",
        (event) => events.push(event),
        undefined,
        undefined,
        "c".repeat(32),
      );

      assert.equal(submits, 2, "completed Bash + 500 must auto-retry");
      assert.deepEqual(runner.submittedInputs, ["run once", TRANSIENT_RETRY_INPUT]);
      assert.equal(captured.payloads.length, 1);
      assert.equal(captured.payloads[0]!.status, "completed");
    } finally {
      setV3MasterSinkSingleton(null);
    }
  });

  test("Codex context overflow visibly rebuilds a smaller exact history suffix without backoff", async () => {
    const captured = makeCapturingSink();
    setV3MasterSinkSingleton(captured.sink);
    try {
      const sm = new SessionManager(makeConfigStub());
      const internals = sm as unknown as {
        _resumeMap: Map<string, string>;
        _resumeMapTimestamps: Map<string, number>;
        _resumeMapProvider: Map<string, string>;
        _saveResumeMap: () => void;
      };
      internals._saveResumeMap = () => {};
      const events: SessionStreamEvent[] = [];
      let submits = 0;
      const runner = new FakeCcbRunner((r) => {
        submits++;
        setImmediate(() => {
          if (submits === 1) {
            r.result({
              is_error: true,
              subtype: "error_during_execution",
              result: "Codex ran out of room in the model's context window.",
              errorClass: "context_too_long",
            });
            return;
          }
          r.text("continued");
          r.result({ stop_reason: "end_turn" });
        });
      });
      const session = makeSession(runner, {
        channel: "webchat",
        userId: "user-1",
        providerTag: "codex",
        ccbSessionId: "thread-full-1",
      } as Partial<AgentSession>);
      internals._resumeMap.set(session.sessionKey, "thread-full-1");
      internals._resumeMapTimestamps.set(session.sessionKey, Date.now());
      internals._resumeMapProvider.set(session.sessionKey, "codex");
      const historicalMessages = [
        {
          id: `srv-${session.peerId}-${session.agentId}-t1`,
          role: "assistant",
          text: `exact-history-${"x".repeat(16_000)}-tail`,
          status: "completed",
        },
      ];

      await sm.submit(
        session,
        "继续原任务",
        (event) => events.push(event),
        undefined,
        undefined,
        "c".repeat(32),
        undefined,
        undefined,
        { historicalMessages },
      );

      assert.equal(submits, 2);
      assert.equal(runner.submittedInputs[0], "继续原任务");
      assert.match(String(runner.submittedInputs[1]), /<openclaude_previous_context>/);
      assert.match(String(runner.submittedInputs[1]), /-tail/);
      assert.match(String(runner.submittedInputs[1]), /<current_user_message>\n继续原任务/);
      assert.ok(events.some((event) =>
        event.kind === "turn_status" && typeof event.status === "object" &&
        event.status?.status === "retrying" && event.status.retry.attempt === 1 &&
        event.status.retry.max === 5
      ));
      assert.equal(events.filter((event) => event.kind === "error").length, 0);
      assert.equal(captured.payloads.length, 1);
      assert.equal(captured.payloads[0]!.status, "completed");
      assert.match(captured.payloads[0]!.text, /continued$/);
    } finally {
      setV3MasterSinkSingleton(null);
    }
  });

  test("CCB PROMPT_TOO_LONG diagnostic clears native resume and safely rebuilds the same turn", async () => {
    const captured = makeCapturingSink();
    setV3MasterSinkSingleton(captured.sink);
    try {
      const sm = new SessionManager(makeConfigStub());
      const internals = sm as unknown as {
        _resumeMap: Map<string, string>;
        _resumeMapTimestamps: Map<string, number>;
        _resumeMapProvider: Map<string, string>;
        _resumeMapLastCost: Map<string, number>;
        _saveResumeMap: () => void;
      };
      internals._saveResumeMap = () => {};
      const events: SessionStreamEvent[] = [];
      const apiError = 'API Error: 413 {"error":{"code":"PROMPT_TOO_LONG","message":"Prompt exceeds the model context window"}}';
      let submits = 0;
      const runner = new FakeCcbRunner((r) => {
        submits += 1;
        setImmediate(() => {
          if (submits === 1) {
            r.text(apiError);
            r.result({
              is_error: true,
              subtype: "error_during_execution",
              result: apiError,
            });
            return;
          }
          r.text("continued after bounded rebuild");
          r.result({ stop_reason: "end_turn" });
        });
      });
      const session = makeSession(runner, {
        channel: "webchat",
        userId: "user-1",
        providerTag: "ccb",
        ccbSessionId: "ccb-full-context",
        _historicalContextInjected: true,
        _historicalContextInjectedKey: "master:previous",
      } as Partial<AgentSession>);
      internals._resumeMap.set(session.sessionKey, "ccb-full-context");
      internals._resumeMapTimestamps.set(session.sessionKey, Date.now());
      internals._resumeMapProvider.set(session.sessionKey, "ccb");
      internals._resumeMapLastCost.set(session.sessionKey, 1);
      let shutdowns = 0;
      session.runner.shutdown = async () => { shutdowns += 1; };
      let clears = 0;
      session.runner.clearSessionId = () => { clears += 1; };

      await sm.submit(
        session,
        "继续原任务",
        (event) => events.push(event),
        undefined,
        undefined,
        "d".repeat(32),
        undefined,
        undefined,
        {
          historicalMessages: [{
            id: `srv-${session.peerId}-${session.agentId}-t1`,
            role: "assistant",
            text: `exact-history-${"x".repeat(16_000)}-tail`,
            status: "completed",
          }],
        },
      );

      assert.equal(submits, 2);
      assert.equal(runner.submittedInputs[0], "继续原任务");
      assert.match(String(runner.submittedInputs[1]), /<openclaude_previous_context>/);
      assert.match(String(runner.submittedInputs[1]), /-tail/);
      assert.equal(shutdowns, 1);
      assert.equal(clears, 1);
      assert.equal(session.ccbSessionId, null);
      assert.equal(internals._resumeMap.has(session.sessionKey), false);
      assert.ok(events.some((event) =>
        event.kind === "turn_status" && typeof event.status === "object" &&
        event.status?.status === "retrying"));
      assert.equal(events.some((event) => event.kind === "error"), false);
      assert.equal(captured.payloads.length, 1);
      assert.equal(captured.payloads[0]!.status, "completed");
      assert.match(captured.payloads[0]!.text, /continued after bounded rebuild$/);
    } finally {
      setV3MasterSinkSingleton(null);
    }
  });

  test("CCB canonical Prompt is too long diagnostic clears native resume and safely rebuilds the same turn", async () => {
    const captured = makeCapturingSink();
    setV3MasterSinkSingleton(captured.sink);
    try {
      const sm = new SessionManager(makeConfigStub());
      const internals = sm as unknown as {
        _resumeMap: Map<string, string>;
        _resumeMapTimestamps: Map<string, number>;
        _resumeMapProvider: Map<string, string>;
        _resumeMapLastCost: Map<string, number>;
        _saveResumeMap: () => void;
      };
      internals._saveResumeMap = () => {};
      const events: SessionStreamEvent[] = [];
      let submits = 0;
      const runner = new FakeCcbRunner((r) => {
        submits += 1;
        setImmediate(() => {
          if (submits === 1) {
            r.text("Prompt is too long");
            r.result({
              is_error: true,
              subtype: "success",
              result: "Prompt is too long",
            });
            return;
          }
          r.text("continued after canonical diagnostic rebuild");
          r.result({ stop_reason: "end_turn" });
        });
      });
      const session = makeSession(runner, {
        channel: "webchat",
        userId: "user-1",
        providerTag: "ccb",
        ccbSessionId: "ccb-full-context-canonical",
        _historicalContextInjected: true,
        _historicalContextInjectedKey: "master:previous",
      } as Partial<AgentSession>);
      internals._resumeMap.set(session.sessionKey, "ccb-full-context-canonical");
      internals._resumeMapTimestamps.set(session.sessionKey, Date.now());
      internals._resumeMapProvider.set(session.sessionKey, "ccb");
      internals._resumeMapLastCost.set(session.sessionKey, 1);
      let shutdowns = 0;
      session.runner.shutdown = async () => { shutdowns += 1; };
      let clears = 0;
      session.runner.clearSessionId = () => { clears += 1; };

      await sm.submit(
        session,
        "继续原任务",
        (event) => events.push(event),
        undefined,
        undefined,
        "1".repeat(32),
        undefined,
        undefined,
        {
          historicalMessages: [{
            id: `srv-${session.peerId}-${session.agentId}-t1`,
            role: "assistant",
            text: `exact-history-${"x".repeat(16_000)}-tail`,
            status: "completed",
          }],
        },
      );

      assert.equal(submits, 2);
      assert.equal(runner.submittedInputs[0], "继续原任务");
      assert.match(String(runner.submittedInputs[1]), /<openclaude_previous_context>/);
      assert.match(String(runner.submittedInputs[1]), /-tail/);
      assert.equal(shutdowns, 1);
      assert.equal(clears, 1);
      assert.equal(session.ccbSessionId, null);
      assert.equal(internals._resumeMap.has(session.sessionKey), false);
      assert.ok(events.some((event) =>
        event.kind === "turn_status" && typeof event.status === "object" &&
        event.status?.status === "retrying"));
      assert.equal(events.some((event) => event.kind === "error"), false);
      assert.equal(captured.payloads.length, 1);
      assert.equal(captured.payloads[0]!.status, "completed");
      assert.match(captured.payloads[0]!.text, /continued after canonical diagnostic rebuild$/);
    } finally {
      setV3MasterSinkSingleton(null);
    }
  });

  test("CCB canonical Prompt is too long after observable work never replays the user turn", async () => {
    const captured = makeCapturingSink();
    setV3MasterSinkSingleton(captured.sink);
    try {
      const sm = new SessionManager(makeConfigStub());
      const events: SessionStreamEvent[] = [];
      const apiError = "Prompt is too long";
      const runner = new FakeCcbRunner((r) => {
        setImmediate(() => {
          r.text("observable partial work\n");
          r.text(apiError);
          r.result({
            is_error: true,
            subtype: "success",
            result: apiError,
          });
        });
      });
      const session = makeSession(runner, {
        channel: "webchat",
        userId: "user-1",
        providerTag: "ccb",
        ccbSessionId: "ccb-overflow-after-output",
      } as Partial<AgentSession>);

      await sm.submit(
        session,
        "do not replay",
        (event) => events.push(event),
        undefined,
        undefined,
        "f".repeat(32),
        undefined,
        undefined,
        {
          historicalMessages: [{
            id: `srv-${session.peerId}-${session.agentId}-t1`,
            role: "assistant",
            text: `history-${"x".repeat(16_000)}-tail`,
            status: "completed",
          }],
        },
      );

      assert.equal(runner.submittedInputs.length, 1);
      assert.equal(events.some((event) =>
        event.kind === "turn_status" && typeof event.status === "object" &&
        event.status?.status === "retrying"), false);
      assert.equal(captured.payloads.length, 1);
      assert.equal(captured.payloads[0]!.errorCode, "context_too_long");
      assert.match(captured.payloads[0]!.text, /observable partial work/);
    } finally {
      setV3MasterSinkSingleton(null);
    }
  });

  test("Codex context overflow after observable work never replays the user turn", async () => {
    const captured = makeCapturingSink();
    setV3MasterSinkSingleton(captured.sink);
    try {
      const sm = new SessionManager(makeConfigStub());
      const events: SessionStreamEvent[] = [];
      const runner = new FakeCcbRunner((r) => {
        setImmediate(() => {
          r.toolPair("tool-write", "Bash", "write completed");
          r.text("work already started");
          r.result({
            is_error: true,
            subtype: "error_during_execution",
            result: "Codex ran out of room in the model's context window.",
            errorClass: "context_too_long",
          });
        });
      });
      const session = makeSession(runner, {
        channel: "webchat",
        userId: "user-1",
        providerTag: "codex",
        ccbSessionId: "thread-full-after-work",
      } as Partial<AgentSession>);

      await sm.submit(
        session,
        "执行一次写操作",
        (event) => events.push(event),
        undefined,
        undefined,
        "e".repeat(32),
        undefined,
        undefined,
        {
          historicalMessages: [{
            id: `srv-${session.peerId}-${session.agentId}-t1`,
            role: "assistant",
            text: `history-${"x".repeat(16_000)}-tail`,
            status: "completed",
          }],
        },
      );

      assert.equal(runner.submittedInputs.length, 1);
      assert.match(String(runner.submittedInputs[0]), /执行一次写操作/);
      assert.equal(
        events.some((event) =>
          event.kind === "turn_status" && typeof event.status === "object" &&
          event.status?.status === "retrying"),
        false,
      );
      assert.equal(captured.payloads.length, 1);
      assert.equal(captured.payloads[0]!.errorCode, "context_too_long");
      assert.equal(captured.payloads[0]!.tools?.length, 1);
    } finally {
      setV3MasterSinkSingleton(null);
    }
  });

  test("browser Stop during retry backoff prevents the next continue attempt", { timeout: 10_000 }, async (t) => {
    const sm = new SessionManager(makeConfigStub());
    (sm as unknown as { _transientRetryDelayMs: () => number })
      ._transientRetryDelayMs = () => 60_000;
    let submits = 0;
    let retryNotice!: () => void;
    const retrying = new Promise<void>((resolve) => { retryNotice = resolve; });
    const runner = new FakeCcbRunner((r) => {
      submits++;
      setImmediate(() => r.result({
        is_error: true,
        subtype: "error_during_execution",
        result: `API Error: 429 ${encodeUpstreamRetryHint(Date.now() + 2 ** 32)}`,
        api_error_status: 429,
      }));
    });
    const session = makeSession(runner);
    (sm as unknown as { sessions: Map<string, AgentSession> }).sessions.set(
      session.sessionKey,
      session,
    );
    const clientMessageId = "msg-stop-retry";
    let completion: Promise<void> | undefined;
    let cleaning: Promise<void> | undefined;
    const cleanup = () => cleaning ??= (async () => {
      try {
        await drainTurnTestCleanup((async () => {
          sm.interruptClientTurn(session.sessionKey, clientMessageId);
          session._externalTurnAbort?.abort(new Error('test cleanup'));
          runner.emitExit({ code: null, signal: 'SIGTERM', crashed: false });
          await session.runner.shutdown();
          await completion?.catch(() => {});
          await sm.awaitPendingPersistence();
        })());
      } finally {
        (sm as unknown as { sessions: Map<string, AgentSession> }).sessions.delete(session.sessionKey);
      }
    })();
    t.after(cleanup);
    try {
      completion = sm.submit(
        session,
        "finish the task",
        (event) => {
          if (
            event.kind === "turn_status" && typeof event.status === "object" &&
            event.status?.status === "retrying"
          ) {
            retryNotice();
          }
        },
        undefined,
        undefined,
        "2".repeat(32),
        undefined,
        undefined,
        {
          replayLifecycle: {
            clientMessageId,
            onStart: () => {},
            onBeforeRelease: () => {},
            onEnd: () => {},
          },
        },
      );

      await waitForTurnTestStage(retrying, completion, t, 'retrying status');
      assert.equal(sm.interruptClientTurn(session.sessionKey, clientMessageId), true);
      await assert.rejects(completion, /abort/i);
      assert.equal(submits, 1);
      assert.deepEqual(runner.submittedInputs, ["finish the task"]);
      assert.equal(session._externalTurnAbort, undefined);
    } finally {
      await cleanup();
    }
  });

  test("non-retryable engine failures remain one attempt", async () => {
    const captured = makeCapturingSink();
    setV3MasterSinkSingleton(captured.sink);
    try {
      const sm = new SessionManager(makeConfigStub());
      const runner = new FakeCcbRunner((r) => {
        setImmediate(() => r.result({
          is_error: true,
          subtype: "error_during_execution",
          result: "insufficient credits, balance too low",
          errorClass: "insufficient_credits",
        }));
      });
      const session = makeSession(runner, {
        channel: "webchat",
        userId: "user-1",
      } as Partial<AgentSession>);

      await sm.submit(
        session,
        "paid request",
        () => {},
        undefined,
        undefined,
        "1".repeat(32),
      );

      assert.deepEqual(runner.submittedInputs, ["paid request"]);
      assert.equal(captured.payloads.length, 1);
      assert.equal(captured.payloads[0]!.errorCode, "insufficient_credits");
    } finally {
      setV3MasterSinkSingleton(null);
    }
  });

  test("writes post-terminal Bash tails as immutable continuations before live delivery", async () => {
    const captured = makeCapturingSink();
    setV3MasterSinkSingleton(captured.sink);
    try {
      const sm = new SessionManager(makeConfigStub());
      const events: SessionStreamEvent[] = [];
      const rawTail = {
        type: "system",
        subtype: "bash_output_tail",
        tool_use_id: "tool-bg",
        tail: "late complete stdout",
        total_bytes: 20,
        truncated_head: false,
        futureExactField: { keep: true },
      };
      const runner = new FakeCcbRunner((r) => {
        setImmediate(() => {
          r.toolPair("tool-bg", "Bash", "initial output");
          r.text("the command continues in background");
          r.result({ stop_reason: "end_turn", usage: { output_tokens: 3 } });
          setTimeout(() => r.msg(rawTail), 10);
        });
      });
      const session = makeSession(runner, {
        channel: "webchat",
        userId: "user-1",
      } as Partial<AgentSession>);

      await sm.submit(
        session,
        "start background command",
        (event) => events.push(event),
        undefined,
        undefined,
        "d".repeat(32),
      );
      await new Promise((resolve) => setTimeout(resolve, 40));
      await sm.awaitPendingPersistence();

      assert.equal(captured.payloads.length, 2);
      const [main, continuation] = captured.payloads;
      assert.equal(continuation!.continuationOfTurnKey, main!.turnKey);
      assert.equal(continuation!.text, "");
      assert.equal(continuation!.status, "completed");
      assert.deepEqual(continuation!.runtimeEvents?.map((event) => event.payload), [rawTail]);
      assert.ok(events.some((event) =>
        event.kind === "block" &&
        event.block.kind === "tool_output_tail" &&
        event.block.tail === rawTail.tail
      ));
    } finally {
      setV3MasterSinkSingleton(null);
    }
  });

  test("crash(code!=0)→ 部分 text/thinking/tools/segments 以 status='crashed' 落 sink", async () => {
    const captured = makeCapturingSink();
    const usageBag = collectTurnCompleted();
    setV3MasterSinkSingleton(captured.sink);
    try {
      const sm = new SessionManager(makeConfigStub());
      const events: SessionStreamEvent[] = [];
      let session!: AgentSession;
      const runner = new FakeCcbRunner((r) => {
        setImmediate(() => {
          r.thinking("half thought");
          r.text("partial ans");
          r.plan({
            blockId: "plan-live",
            text: "first plan",
            steps: [{ step: "inspect", status: "inProgress" }],
            partial: true,
          });
          r.plan({
            blockId: "plan-live",
            text: "updated plan",
            steps: [{ step: "inspect", status: "completed" }],
            partial: false,
          });
          r.goal({
            blockId: "goal-live",
            objective: "preserve everything",
            status: "in_progress",
            tokenBudget: null,
          });
          r.toolPair("tu1", "Bash", "tool output before crash");
          r.text("wer");
          session.runner.emit("billing", {
            requestId: "crash-usage-request",
            turnKey: session._currentTurnKey,
            engineSessionId: `oceng-${"c".repeat(48)}`,
            status: "error",
            durationMs: 123,
            usage: {
              input_tokens: 7,
              output_tokens: 3,
              cache_read_input_tokens: 2,
              cache_creation_input_tokens: 1,
            },
          });
          r.emitExit({ code: 1, signal: null, crashed: true });
        });
      });
      session = makeSession(runner, {
        channel: "webchat",
        userId: "user-1",
      } as Partial<AgentSession>);

      await runOneTurn(sm, session, events);

      // 150ms flush 已在 resolve 前完成(settle 在 flush 内)
      assert.equal(captured.payloads.length, 1);
      const p = captured.payloads[0];
      assert.equal(p.status, "crashed");
      assert.equal(p.sessionId, "engine-peer");
      assert.equal(p.turnIndex, 1);
      assert.equal(session.turns, 1, "partial paid output must consume its logical turn index");
      assert.equal(p.text, "partial answer");
      assert.equal(p.thinkingText, "half thought");
      assert.equal(p.requestId, "req-unit");
      assert.equal(p.agentSessionId, "ccb-sess-1");
      assert.deepEqual(p.usage, {
        inputTokens: 7,
        outputTokens: 3,
        cacheReadTokens: 2,
        cacheCreationTokens: 1,
        totalTokens: 13,
        turn: 1,
      });
      assert.equal(p.tools?.length, 1);
      assert.equal(p.tools?.[0].toolName, "Bash");
      assert.equal(p.tools?.[0].output, "tool output before crash");
      assert.equal(p.structuredBlocks?.length, 3);
      assert.deepEqual(
        p.structuredBlocks?.map((block) => ({
          kind: block.kind,
          blockId: block.blockId,
          text: block.text,
          objective: block.objective,
          status: block.status,
          partial: block.partial,
        })),
        [
          {
            kind: "plan",
            blockId: "plan-live",
            text: "first plan",
            objective: undefined,
            status: undefined,
            partial: true,
          },
          {
            kind: "plan",
            blockId: "plan-live",
            text: "updated plan",
            objective: undefined,
            status: undefined,
            partial: false,
          },
          {
            kind: "goal",
            blockId: "goal-live",
            text: undefined,
            objective: "preserve everything",
            status: "in_progress",
            partial: undefined,
          },
        ],
      );
      const structuredOrdinals = p.structuredBlocks?.map((block) => block._ocEventOrdinal as number) ?? [];
      assert.equal(structuredOrdinals.length, 3);
      assert.ok(structuredOrdinals.every((ordinal, index) =>
        Number.isSafeInteger(ordinal) && (index === 0 || ordinal > structuredOrdinals[index - 1]!)),
      );
      // Fix B per-segment:text → tool → text 分成 s0/s1
      assert.deepEqual(
        p.assistantSegments?.map((s) => ({ index: s.index, text: s.text })),
        [
          { index: 0, text: "partial ans" },
          { index: 1, text: "wer" },
        ],
      );
      assert.equal(p.thinkingSegments?.length, 1);
      assert.ok(
        p.runtimeEvents?.some((event) =>
          (event.payload as { type?: unknown }).type === "terminal_error" &&
          (event.payload as { code?: unknown }).code === "RUNNER_CRASHED"
        ),
        "crash reason itself must be part of the immutable tape",
      );

      // 用户可见错误帧 + turn 正常 resolve
      assert.ok(
        events.some((e) => e.kind === "error" && e.error.includes("code 1")),
        "crash 需产生可见错误帧",
      );
      // flush promise 已注册进 pending-persistence 并排空
      await sm.awaitPendingPersistence();
      assert.equal(usageBag.events.length, 1, "crash path must emit exactly one usage event");
      assert.equal(usageBag.events[0]!.terminalStatus, "crashed");
      assert.equal(usageBag.events[0]!.turnIndex, 1);
      assert.ok((usageBag.events[0]!.durationMs ?? 0) >= 0);
    } finally {
      usageBag.stop();
      setV3MasterSinkSingleton(null);
    }
  });

  test("interrupt(SIGTERM)→ SERVICE_RESTART waived yellow, not RUNNER_CRASHED red", async () => {
    const captured = makeCapturingSink();
    const usageBag = collectTurnCompleted();
    setV3MasterSinkSingleton(captured.sink);
    try {
      const sm = new SessionManager(makeConfigStub());
      const events: SessionStreamEvent[] = [];
      const runner = new FakeCcbRunner((r) => {
        setImmediate(() => {
          r.text("stopped midway");
          r.emitExit({ code: null, signal: "SIGTERM", crashed: true });
        });
      });
      const session = makeSession(runner, {
        channel: "webchat",
        userId: "user-1",
      } as Partial<AgentSession>);

      await runOneTurn(sm, session, events);

      assert.equal(captured.payloads.length, 1);
      assert.equal(captured.payloads[0].status, "interrupted");
      assert.equal(captured.payloads[0].errorCode, "SERVICE_RESTART");
      assert.equal(captured.payloads[0].waiveReason, "no_response");
      assert.equal(captured.payloads[0].text, "stopped midway");
      assert.ok(events.some((e) => e.kind === "error" && e.error.includes("SIGTERM")));
      assert.equal(usageBag.events.length, 1, "interrupt path must emit exactly one usage event");
      assert.equal(usageBag.events[0]!.terminalStatus, "aborted");
    } finally {
      usageBag.stop();
      setV3MasterSinkSingleton(null);
    }
  });

  test("planned teardown SIGKILL → SERVICE_RESTART", async () => {
    const captured = makeCapturingSink();
    setV3MasterSinkSingleton(captured.sink);
    try {
      const sm = new SessionManager(makeConfigStub());
      const events: SessionStreamEvent[] = [];
      const runner = new FakeCcbRunner((r) => {
        setImmediate(() => {
          r.text("killed after grace");
          r.emitExit({ code: null, signal: "SIGKILL", crashed: true });
        });
      });
      const session = makeSession(runner, {
        channel: "webchat",
        userId: "user-1",
      } as Partial<AgentSession>);
      session._plannedTeardown = "service_restart";

      await runOneTurn(sm, session, events);

      assert.equal(captured.payloads.length, 1);
      assert.equal(captured.payloads[0].status, "interrupted");
      assert.equal(captured.payloads[0].errorCode, "SERVICE_RESTART");
      assert.equal(captured.payloads[0].waiveReason, "no_response");
    } finally {
      setV3MasterSinkSingleton(null);
    }
  });

  test("gateway-initiated shutdown escalated to SIGKILL (crashed=false) → SERVICE_RESTART, not RUNNER_CRASHED", async () => {
    // Runner sets shuttingDown before the process dies, so the exit carries
    // crashed:false even though grace expired and it had to be SIGKILLed.
    // Reporting RUNNER_CRASHED here made master respawn → recycle → loop.
    const captured = makeCapturingSink();
    setV3MasterSinkSingleton(captured.sink);
    try {
      const sm = new SessionManager(makeConfigStub());
      const events: SessionStreamEvent[] = [];
      const runner = new FakeCcbRunner((r) => {
        setImmediate(() => {
          r.text("recycled mid-turn");
          r.emitExit({ code: null, signal: "SIGKILL", crashed: false });
        });
      });
      const session = makeSession(runner, {
        channel: "webchat",
        userId: "user-1",
      } as Partial<AgentSession>);
      assert.equal(session._plannedTeardown, undefined);

      await runOneTurn(sm, session, events);

      assert.equal(captured.payloads.length, 1);
      assert.equal(captured.payloads[0].status, "interrupted");
      assert.equal(captured.payloads[0].errorCode, "SERVICE_RESTART");
      assert.equal(captured.payloads[0].waiveReason, "no_response");
      assert.equal(captured.payloads[0].text, "recycled mid-turn");
    } finally {
      setV3MasterSinkSingleton(null);
    }
  });

  test("unplanned SIGKILL stays RUNNER_CRASHED", async () => {
    const captured = makeCapturingSink();
    setV3MasterSinkSingleton(captured.sink);
    try {
      const sm = new SessionManager(makeConfigStub());
      const events: SessionStreamEvent[] = [];
      const runner = new FakeCcbRunner((r) => {
        setImmediate(() => {
          r.text("oom");
          r.emitExit({ code: null, signal: "SIGKILL", crashed: true });
        });
      });
      const session = makeSession(runner, {
        channel: "webchat",
        userId: "user-1",
      } as Partial<AgentSession>);

      await runOneTurn(sm, session, events);

      assert.equal(captured.payloads.length, 1);
      assert.equal(captured.payloads[0].status, "interrupted");
      assert.equal(captured.payloads[0].errorCode, "RUNNER_CRASHED");
    } finally {
      setV3MasterSinkSingleton(null);
    }
  });

  test("normal result emits exactly one turn.completed with terminalStatus=completed", async () => {
    const usageBag = collectTurnCompleted();
    try {
      const sm = new SessionManager(makeConfigStub());
      const events: SessionStreamEvent[] = [];
      const runner = new FakeCcbRunner((r) => {
        setImmediate(() => {
          r.text("hello");
          r.result({
            usage: { input_tokens: 2, output_tokens: 1 },
            total_cost_usd: 0.01,
          });
        });
      });
      const session = makeSession(runner);
      await runOneTurn(sm, session, events);
      assert.equal(usageBag.events.length, 1, "completed path must emit exactly one usage event");
      assert.equal(usageBag.events[0]!.terminalStatus, "completed");
      assert.equal(usageBag.events[0]!.turnIndex, 1);
      assert.equal(usageBag.events[0]!.usage.inputTokens, 2);
      assert.equal(usageBag.events[0]!.usage.outputTokens, 1);
    } finally {
      usageBag.stop();
    }
  });

  test("browser Stop uses one engine-confirmed USER_CANCELLED terminal tape", async () => {
    const captured = makeCapturingSink();
    const usageBag = collectTurnCompleted();
    setV3MasterSinkSingleton(captured.sink);
    try {
      const sm = new SessionManager(makeConfigStub());
      const events: SessionStreamEvent[] = [];
      const dispatchId = "11111111-1111-4111-8111-111111111111";
      let startedResolve!: () => void;
      const started = new Promise<void>((resolve) => {
        startedResolve = resolve;
      });
      let session!: AgentSession;
      const runner = new FakeCcbRunner((r) => {
        setImmediate(() => {
          r.text("partial answer before Stop");
          startedResolve();
        });
      });
      let interruptCalls = 0;
      runner.interrupt = () => {
        interruptCalls += 1;
        setImmediate(() => {
          session.runner.emit("billing", {
            requestId: "req-unit",
            engineSessionId: `oceng-${"d".repeat(48)}`,
            status: "error",
            terminalCode: "USER_CANCELLED",
            durationMs: 123,
            usage: { input_tokens: 7, output_tokens: 3 },
          });
          runner.result({
            is_error: true,
            result: "codex turn interrupted",
            stop_reason: "interrupted",
            usage: { input_tokens: 7, output_tokens: 3 },
          });
        });
        return false;
      };
      session = makeSession(runner, {
        channel: "webchat",
        userId: "user-1",
        _currentDispatch: {
          userId: "user-1",
          sessionId: "engine-peer",
          clientMessageId: "msg-stop-confirmed",
          dispatchId,
          attemptNo: 1,
        },
      } as Partial<AgentSession>);
      (sm as unknown as { sessions: Map<string, AgentSession> }).sessions.set(
        session.sessionKey,
        session,
      );

      const completion = runOneTurn(sm, session, events);
      await started;
      assert.equal(sm.interrupt(session.sessionKey, "user"), true);
      assert.equal(sm.interrupt(session.sessionKey, "user"), true, "repeat Stop remains idempotent");
      await completion;
      await sm.awaitPendingPersistence();

      assert.equal(interruptCalls, 1, "one logical Stop sends one cooperative interrupt");
      assert.equal(captured.payloads.length, 1, "one logical turn writes one terminal tape");
      const payload = captured.payloads[0]!;
      assert.equal(payload.status, "interrupted");
      assert.equal(payload.errorCode, "USER_CANCELLED");
      assert.equal(payload.text, "partial answer before Stop");
      assert.equal(payload.dispatchId, dispatchId);
      assert.equal(payload.attemptNo, 1);
      assert.deepEqual(payload.usage, {
        inputTokens: 7,
        outputTokens: 3,
        cacheReadTokens: 0,
        cacheCreationTokens: 0,
        totalTokens: 10,
        turn: 1,
      });
      assert.equal(payload.engineBilling?.terminalCode, "USER_CANCELLED");
      assert.equal(
        payload.runtimeEvents?.filter((event) => {
          const terminal = event.payload as { type?: unknown; code?: unknown };
          return terminal.type === "terminal_error" && terminal.code === "USER_CANCELLED";
        }).length,
        1,
      );
      assert.equal(usageBag.events.length, 1, "Stop path must emit exactly one usage event");
      assert.equal(usageBag.events[0]!.terminalStatus, "stopped");

    } finally {
      usageBag.stop();
      setV3MasterSinkSingleton(null);
    }
  });

  // OCV5-435: a browser Stop that reached the gateway before this turn's engine
  // run existed must stop that exact turn as soon as the run is created.
  // Previously it was answered TURN_NOT_ACTIVE and the turn ran unseen (a Codex
  // question then hung in waiting_for_user behind a hidden card).
  function runOneTurnFor(
    sm: SessionManager,
    session: AgentSession,
    events: SessionStreamEvent[],
    clientMessageId: string,
  ): Promise<void> {
    return (sm as unknown as {
      _runOneTurn: (...args: unknown[]) => Promise<void>;
    })._runOneTurn(
      session, "ask me first", (e: SessionStreamEvent) => events.push(e), "req-unit",
      undefined, undefined, undefined, undefined, undefined, undefined, clientMessageId,
    );
  }

  function makeStoppableRunner(): { runner: FakeCcbRunner; interruptCalls: () => number; bind: (s: AgentSession) => void } {
    let calls = 0;
    let session!: AgentSession;
    const runner = new FakeCcbRunner((r) => {
      setImmediate(() => {
        if (calls > 0) return;
        r.text("model answered");
        r.result({ usage: { input_tokens: 5, output_tokens: 2 } });
      });
    });
    runner.interrupt = () => {
      // Only a Stop on a created run reaches the engine; an earlier one has
      // nothing to interrupt (it is what the pre-start fence is for).
      if (!session._persistActiveTurn) return false;
      calls += 1;
      setImmediate(() => {
        session.runner.emit("billing", {
          requestId: "req-unit",
          engineSessionId: `oceng-${"e".repeat(48)}`,
          status: "error",
          terminalCode: "USER_CANCELLED",
          durationMs: 5,
          usage: { input_tokens: 5, output_tokens: 0 },
        });
        runner.result({
          is_error: true,
          result: "codex turn interrupted",
          stop_reason: "interrupted",
          usage: { input_tokens: 5, output_tokens: 0 },
        });
      });
      return false;
    };
    return { runner, interruptCalls: () => calls, bind: (s) => { session = s; } };
  }

  function makeWebchatSession(sm: SessionManager, runner: FakeCcbRunner, clientMessageId: string): AgentSession {
    const session = makeSession(runner, {
      channel: "webchat",
      userId: "user-1",
      _currentDispatch: {
        userId: "user-1",
        sessionId: "engine-peer",
        clientMessageId,
        dispatchId: "22222222-2222-4222-8222-222222222222",
        attemptNo: 1,
      },
    } as Partial<AgentSession>);
    (sm as unknown as { sessions: Map<string, AgentSession> }).sessions.set(session.sessionKey, session);
    return session;
  }

  test("OCV5-435: a Stop fenced before the engine run ends that exact turn as USER_CANCELLED", async () => {
    const captured = makeCapturingSink();
    setV3MasterSinkSingleton(captured.sink);
    try {
      const sm = new SessionManager(makeConfigStub());
      const events: SessionStreamEvent[] = [];
      const { runner, interruptCalls, bind } = makeStoppableRunner();
      const session = makeWebchatSession(sm, runner, "m-prestart-0001");
      bind(session);

      sm.fencePreStartStop(session.peerId, "m-prestart-0001");
      await runOneTurnFor(sm, session, events, "m-prestart-0001");
      await sm.awaitPendingPersistence();

      assert.equal(interruptCalls(), 1, "the run is interrupted the moment it exists");
      assert.equal(captured.payloads.length, 1);
      assert.equal(captured.payloads[0]!.status, "interrupted");
      assert.equal(captured.payloads[0]!.errorCode, "USER_CANCELLED");
      assert.equal(captured.payloads[0]!.text ?? "", "", "no model output reaches the tape");
    } finally {
      setV3MasterSinkSingleton(null);
    }
  });

  test("OCV5-435: the pre-start fence is exact and consumed once", async () => {
    const captured = makeCapturingSink();
    setV3MasterSinkSingleton(captured.sink);
    try {
      const sm = new SessionManager(makeConfigStub());
      const other = makeStoppableRunner();
      const otherSession = makeWebchatSession(sm, other.runner, "m-prestart-other");
      other.bind(otherSession);
      sm.fencePreStartStop(otherSession.peerId, "m-prestart-0002");
      await runOneTurnFor(sm, otherSession, [], "m-prestart-other");
      assert.equal(other.interruptCalls(), 0, "a different turn of the same peer is not stopped");

      const once = makeStoppableRunner();
      const onceSession = makeWebchatSession(sm, once.runner, "m-prestart-0002");
      once.bind(onceSession);
      await runOneTurnFor(sm, onceSession, [], "m-prestart-0002");
      assert.equal(once.interruptCalls(), 1);

      const again = makeStoppableRunner();
      const againSession = makeWebchatSession(sm, again.runner, "m-prestart-0002");
      again.bind(againSession);
      await runOneTurnFor(sm, againSession, [], "m-prestart-0002");
      assert.equal(again.interruptCalls(), 0, "the fence does not outlive the turn it stopped");
      await sm.awaitPendingPersistence();
    } finally {
      setV3MasterSinkSingleton(null);
    }
  });

  test("OCV5-435: an expired pre-start fence does not stop a later run", async () => {
    const captured = makeCapturingSink();
    setV3MasterSinkSingleton(captured.sink);
    try {
      const sm = new SessionManager(makeConfigStub());
      const { runner, interruptCalls, bind } = makeStoppableRunner();
      const session = makeWebchatSession(sm, runner, "m-prestart-0004");
      bind(session);
      sm.fencePreStartStop(session.peerId, "m-prestart-0004", 1);
      await new Promise((resolve) => setTimeout(resolve, 5));
      await runOneTurnFor(sm, session, [], "m-prestart-0004");
      await sm.awaitPendingPersistence();
      assert.equal(interruptCalls(), 0);
    } finally {
      setV3MasterSinkSingleton(null);
    }
  });

  test("OCV5-435: admission of the same send keeps an overtaking Stop armed however long the run takes", async () => {
    const captured = makeCapturingSink();
    setV3MasterSinkSingleton(captured.sink);
    try {
      const sm = new SessionManager(makeConfigStub());
      const { runner, interruptCalls, bind } = makeStoppableRunner();
      const session = makeWebchatSession(sm, runner, "m-prestart-0005");
      bind(session);
      sm.fencePreStartStop(session.peerId, "m-prestart-0005", 30, 0);
      sm.adoptPreStartStopOnAdmission(session.peerId, "m-prestart-0005", 0);
      await new Promise((resolve) => setTimeout(resolve, 60));
      await runOneTurnFor(sm, session, [], "m-prestart-0005");
      await sm.awaitPendingPersistence();
      assert.equal(interruptCalls(), 1, "the short fence became an admitted-turn fence");
    } finally {
      setV3MasterSinkSingleton(null);
    }
  });

  test("OCV5-435: an overtaking Stop for one send attempt does not stop a resend of the same message", async () => {
    const captured = makeCapturingSink();
    setV3MasterSinkSingleton(captured.sink);
    try {
      const sm = new SessionManager(makeConfigStub());
      const { runner, interruptCalls, bind } = makeStoppableRunner();
      const session = makeWebchatSession(sm, runner, "m-prestart-0006");
      bind(session);
      sm.fencePreStartStop(session.peerId, "m-prestart-0006", 30_000, 0);
      sm.adoptPreStartStopOnAdmission(session.peerId, "m-prestart-0006", 1);
      await runOneTurnFor(sm, session, [], "m-prestart-0006");
      await sm.awaitPendingPersistence();
      assert.equal(interruptCalls(), 0);
    } finally {
      setV3MasterSinkSingleton(null);
    }
  });

  test("OCV5-435: send attempts are read from the browser's Stop control id and message idempotency key", () => {
    assert.equal(stopControlSendAttempt("control:stop:m-a1", "m-a1"), 0);
    assert.equal(stopControlSendAttempt("control:stop:m-a1:attempt:4", "m-a1"), 4);
    assert.equal(stopControlSendAttempt("control:stop:m-a1:recovery-fence", "m-a1"), undefined);
    assert.equal(stopControlSendAttempt("control:stop:hq1w2e3", "m-a1"), undefined);
    assert.equal(stopControlSendAttempt(undefined, "m-a1"), undefined);
    assert.equal(messageSendAttempt("web:m-a1:0", "m-a1"), 0);
    assert.equal(messageSendAttempt("web:m-a1:7", "m-a1"), 7);
    assert.equal(messageSendAttempt("web:m-b2:7", "m-a1"), undefined);
    assert.equal(messageSendAttempt("hk3j4", "m-a1"), undefined);
  });

  test("OCV5-435: an exact Stop before terminal persistence exists arms the pre-start fence", async () => {
    const captured = makeCapturingSink();
    setV3MasterSinkSingleton(captured.sink);
    try {
      const sm = new SessionManager(makeConfigStub());
      const { runner, interruptCalls, bind } = makeStoppableRunner();
      const session = makeWebchatSession(sm, runner, "m-prestart-0003");
      bind(session);
      session._runningClientMessageId = "m-prestart-0003";
      assert.equal(session._persistActiveTurn, undefined);

      assert.equal(sm.interruptClientTurn(session.sessionKey, "m-prestart-0003"), false,
        "no engine run to interrupt yet");
      await runOneTurnFor(sm, session, [], "m-prestart-0003");
      await sm.awaitPendingPersistence();

      assert.equal(interruptCalls(), 1);
      assert.equal(captured.payloads[0]?.errorCode, "USER_CANCELLED");
    } finally {
      setV3MasterSinkSingleton(null);
    }
  });

  test("browser Stop maps the real CCB Request was aborted result to USER_CANCELLED", async () => {
    const captured = makeCapturingSink();
    setV3MasterSinkSingleton(captured.sink);
    try {
      const sm = new SessionManager(makeConfigStub());
      const events: SessionStreamEvent[] = [];
      const dispatchId = "44444444-4444-4444-8444-444444444444";
      let startedResolve!: () => void;
      const started = new Promise<void>((resolve) => {
        startedResolve = resolve;
      });
      const runner = new FakeCcbRunner((r) => {
        setImmediate(() => {
          r.text("partial CCB answer before Stop");
          startedResolve();
        });
      });
      runner.interrupt = () => {
        setImmediate(() => {
          runner.result({
            is_error: true,
            subtype: "error_during_execution",
            errors: [
              "[ede_diagnostic] result_type=user last_content_type=n/a stop_reason=null",
              "Error: Request was aborted.\n    at withRetry (/app/node_modules/@anthropic-ai/claude-agent-sdk/cli.js:1:1)",
            ],
            usage: { input_tokens: 7, output_tokens: 0 },
          });
        });
        return true;
      };
      const session = makeSession(runner, {
        channel: "webchat",
        userId: "user-1",
        _currentDispatch: {
          userId: "user-1",
          sessionId: "engine-peer",
          clientMessageId: "msg-stop-real-ccb-abort",
          dispatchId,
          attemptNo: 1,
        },
      } as Partial<AgentSession>);
      (sm as unknown as { sessions: Map<string, AgentSession> }).sessions.set(
        session.sessionKey,
        session,
      );

      const completion = runOneTurn(sm, session, events);
      await started;
      assert.equal(sm.interrupt(session.sessionKey, "user"), true);
      await completion;
      await sm.awaitPendingPersistence();

      assert.equal(captured.payloads.length, 1);
      const payload = captured.payloads[0]!;
      assert.equal(payload.status, "interrupted");
      assert.equal(payload.errorCode, "USER_CANCELLED");
      assert.equal(payload.errorDetail, "本轮已由用户停止。");
      assert.equal(payload.text, "partial CCB answer before Stop");
      assert.equal(payload.dispatchId, dispatchId);
      assert.deepEqual(
        events.filter((event) => event.kind === "error"),
        [{ kind: "error", error: "本轮已由用户停止。", errorCode: "user_cancelled" }],
      );
    } finally {
      setV3MasterSinkSingleton(null);
    }
  });

  test("browser Stop maps official Claude Code aborted_streaming to USER_CANCELLED", async () => {
    const captured = makeCapturingSink();
    setV3MasterSinkSingleton(captured.sink);
    try {
      const sm = new SessionManager(makeConfigStub());
      const events: SessionStreamEvent[] = [];
      let startedResolve!: () => void;
      const started = new Promise<void>((resolve) => { startedResolve = resolve; });
      const runner = new FakeCcbRunner((r) => {
        setImmediate(() => {
          r.text("partial official answer before Stop");
          startedResolve();
        });
      });
      runner.interrupt = () => {
        setImmediate(() => {
          runner.result({
            is_error: true,
            subtype: "error_during_execution",
            terminal_reason: "aborted_streaming",
            stop_reason: null,
            total_cost_usd: 0.000525,
            usage: { input_tokens: 13, output_tokens: 2 },
          });
        });
        return true;
      };
      const session = makeSession(runner, {
        channel: "webchat",
        userId: "user-1",
        model: "cursor-fable-5.1-high",
        providerTag: "cursor",
        _currentDispatch: {
          userId: "user-1",
          sessionId: "engine-peer",
          clientMessageId: "msg-stop-official-abort",
          dispatchId: "77777777-7777-4777-8777-777777777777",
          attemptNo: 1,
        },
      } as Partial<AgentSession>, { harness: "official-cc", authorityEngine: "cursor" } as EngineCreateOpts);
      (sm as unknown as { sessions: Map<string, AgentSession> }).sessions.set(session.sessionKey, session);

      const completion = runOneTurn(sm, session, events);
      await started;
      assert.equal(sm.interrupt(session.sessionKey, "user"), true);
      await completion;
      await sm.awaitPendingPersistence();

      assert.equal(captured.payloads.length, 1);
      const payload = captured.payloads[0]!;
      assert.equal(payload.status, "interrupted");
      assert.equal(payload.errorCode, "USER_CANCELLED");
      assert.equal(payload.errorDetail, "本轮已由用户停止。");
      assert.equal(payload.text, "partial official answer before Stop");
      assert.equal(session.totalCostUSD, 0, "official CLI pseudo-USD must remain ignored on Stop");
      assert.deepEqual(
        events.filter((event) => event.kind === "error"),
        [{ kind: "error", error: "本轮已由用户停止。", errorCode: "user_cancelled" }],
      );
    } finally {
      setV3MasterSinkSingleton(null);
    }
  });

  test("browser Stop maps the DeepSeek CCB null-stop diagnostic to USER_CANCELLED", async () => {
    const captured = makeCapturingSink();
    setV3MasterSinkSingleton(captured.sink);
    try {
      const sm = new SessionManager(makeConfigStub());
      const events: SessionStreamEvent[] = [];
      const dispatchId = "55555555-5555-4555-8555-555555555555";
      let startedResolve!: () => void;
      const started = new Promise<void>((resolve) => {
        startedResolve = resolve;
      });
      const runner = new FakeCcbRunner((r) => {
        setImmediate(() => {
          r.text("partial DeepSeek answer before Stop");
          startedResolve();
        });
      });
      runner.interrupt = () => {
        setImmediate(() => {
          runner.result({
            is_error: true,
            subtype: "error_during_execution",
            errors: [
              "[ede_diagnostic] result_type=user last_content_type=n/a stop_reason=null",
            ],
            usage: { input_tokens: 30_875, output_tokens: 0 },
          });
        });
        return true;
      };
      const session = makeSession(runner, {
        channel: "webchat",
        userId: "user-1",
        _currentDispatch: {
          userId: "user-1",
          sessionId: "engine-peer",
          clientMessageId: "msg-stop-deepseek-null-stop",
          dispatchId,
          attemptNo: 1,
        },
      } as Partial<AgentSession>);
      (sm as unknown as { sessions: Map<string, AgentSession> }).sessions.set(
        session.sessionKey,
        session,
      );

      const completion = runOneTurn(sm, session, events);
      await started;
      assert.equal(sm.interrupt(session.sessionKey, "user"), true);
      await completion;
      await sm.awaitPendingPersistence();

      assert.equal(captured.payloads.length, 1);
      const payload = captured.payloads[0]!;
      assert.equal(payload.status, "interrupted");
      assert.equal(payload.errorCode, "USER_CANCELLED");
      assert.equal(payload.errorDetail, "本轮已由用户停止。");
      assert.equal(payload.text, "partial DeepSeek answer before Stop");
      assert.equal(payload.dispatchId, dispatchId);
      assert.deepEqual(
        events.filter((event) => event.kind === "error"),
        [{ kind: "error", error: "本轮已由用户停止。", errorCode: "user_cancelled" }],
      );
    } finally {
      setV3MasterSinkSingleton(null);
    }
  });

  test("browser Stop maps the DeepSeek CCB empty-message null-stop diagnostic to USER_CANCELLED", async () => {
    const captured = makeCapturingSink();
    setV3MasterSinkSingleton(captured.sink);
    try {
      const sm = new SessionManager(makeConfigStub());
      const events: SessionStreamEvent[] = [];
      const dispatchId = "66666666-6666-4666-8666-666666666666";
      let startedResolve!: () => void;
      const started = new Promise<void>((resolve) => {
        startedResolve = resolve;
      });
      const runner = new FakeCcbRunner((r) => {
        setImmediate(() => {
          r.thinking("partial DeepSeek thinking before Stop");
          startedResolve();
        });
      });
      runner.interrupt = () => {
        setImmediate(() => {
          runner.result({
            is_error: true,
            subtype: "error_during_execution",
            errors: [
              "[ede_diagnostic] result_type=undefined last_content_type=n/a stop_reason=null",
            ],
            usage: { input_tokens: 30_870, output_tokens: 0 },
          });
        });
        return true;
      };
      const session = makeSession(runner, {
        channel: "webchat",
        userId: "user-1",
        _currentDispatch: {
          userId: "user-1",
          sessionId: "engine-peer",
          clientMessageId: "msg-stop-deepseek-empty-message",
          dispatchId,
          attemptNo: 1,
        },
      } as Partial<AgentSession>);
      (sm as unknown as { sessions: Map<string, AgentSession> }).sessions.set(
        session.sessionKey,
        session,
      );

      const completion = runOneTurn(sm, session, events);
      await started;
      assert.equal(sm.interrupt(session.sessionKey, "user"), true);
      await completion;
      await sm.awaitPendingPersistence();

      assert.equal(captured.payloads.length, 1);
      const payload = captured.payloads[0]!;
      assert.equal(payload.status, "interrupted");
      assert.equal(payload.errorCode, "USER_CANCELLED");
      assert.equal(payload.errorDetail, "本轮已由用户停止。");
      assert.equal(payload.thinkingText, "partial DeepSeek thinking before Stop");
      assert.equal(payload.dispatchId, dispatchId);
      assert.deepEqual(
        events.filter((event) => event.kind === "error"),
        [{ kind: "error", error: "本轮已由用户停止。", errorCode: "user_cancelled" }],
      );
    } finally {
      setV3MasterSinkSingleton(null);
    }
  });

  test("browser Stop during a CCB tool call (stop_reason=tool_use) maps to USER_CANCELLED", async () => {
    // INC-20260903-CCB-TOOL-PHASE-STOP-RED-CARD: query.ts aborted_tools yields
    // "[Request interrupted by user for tool use]" and keeps the last API
    // stop_reason=tool_use, so QueryEngine emits error_during_execution with a
    // tool_use diagnostic. The old exact-string allowlist only knew
    // stop_reason=null and painted the turn as ENGINE_ERROR.
    const captured = makeCapturingSink();
    setV3MasterSinkSingleton(captured.sink);
    try {
      const sm = new SessionManager(makeConfigStub());
      const events: SessionStreamEvent[] = [];
      const dispatchId = "77777777-7777-4777-8777-777777777777";
      let startedResolve!: () => void;
      const started = new Promise<void>((resolve) => {
        startedResolve = resolve;
      });
      const runner = new FakeCcbRunner((r) => {
        setImmediate(() => {
          r.text("checking the deploy state");
          r.msg({
            type: "assistant",
            message: { content: [{ type: "tool_use", id: "toolu_stop_1", name: "Bash", input: { command: "git log" } }] },
          });
          startedResolve();
        });
      });
      runner.interrupt = () => {
        setImmediate(() => {
          runner.result({
            is_error: true,
            subtype: "error_during_execution",
            stop_reason: "tool_use",
            errors: [
              "[ede_diagnostic] result_type=user last_content_type=n/a stop_reason=tool_use",
            ],
            usage: { input_tokens: 116_633, output_tokens: 5_545 },
          });
        });
        return true;
      };
      const session = makeSession(runner, {
        channel: "webchat",
        userId: "user-1",
        _currentDispatch: {
          userId: "user-1",
          sessionId: "engine-peer",
          clientMessageId: "msg-stop-ccb-tool-phase",
          dispatchId,
          attemptNo: 1,
        },
      } as Partial<AgentSession>);
      (sm as unknown as { sessions: Map<string, AgentSession> }).sessions.set(
        session.sessionKey,
        session,
      );

      const completion = runOneTurn(sm, session, events);
      await started;
      assert.equal(sm.interrupt(session.sessionKey, "user"), true);
      await completion;
      await sm.awaitPendingPersistence();

      assert.equal(captured.payloads.length, 1);
      const payload = captured.payloads[0]!;
      assert.equal(payload.status, "interrupted");
      assert.equal(payload.errorCode, "USER_CANCELLED");
      assert.equal(payload.errorDetail, "本轮已由用户停止。");
      assert.equal(payload.text, "checking the deploy state");
      assert.equal(payload.dispatchId, dispatchId);
      assert.deepEqual(
        events.filter((event) => event.kind === "error"),
        [{ kind: "error", error: "本轮已由用户停止。", errorCode: "user_cancelled" }],
      );
    } finally {
      setV3MasterSinkSingleton(null);
    }
  });

  test("a tool_use diagnostic with extra errors is still a real CCB error", async () => {
    const captured = makeCapturingSink();
    setV3MasterSinkSingleton(captured.sink);
    try {
      const sm = new SessionManager(makeConfigStub());
      const events: SessionStreamEvent[] = [];
      let startedResolve!: () => void;
      const started = new Promise<void>((resolve) => {
        startedResolve = resolve;
      });
      const runner = new FakeCcbRunner((r) => {
        setImmediate(() => {
          r.text("partial answer before tool failure");
          startedResolve();
        });
      });
      runner.interrupt = () => {
        setImmediate(() => {
          runner.result({
            is_error: true,
            subtype: "error_during_execution",
            stop_reason: "tool_use",
            errors: [
              "[ede_diagnostic] result_type=user last_content_type=n/a stop_reason=tool_use",
              "Error: upstream request failed",
            ],
            usage: { input_tokens: 11, output_tokens: 2 },
          });
        });
        return true;
      };
      const session = makeSession(runner, {
        channel: "webchat",
        userId: "user-1",
      } as Partial<AgentSession>);
      (sm as unknown as { sessions: Map<string, AgentSession> }).sessions.set(
        session.sessionKey,
        session,
      );

      const completion = runOneTurn(sm, session, events);
      await started;
      assert.equal(sm.interrupt(session.sessionKey, "user"), true);
      await completion;
      await sm.awaitPendingPersistence();

      assert.equal(captured.payloads.length, 1);
      const payload = captured.payloads[0]!;
      assert.notEqual(payload.errorCode, "USER_CANCELLED");
      assert.equal(
        events.some(
          (event) => event.kind === "error" && event.errorCode === "user_cancelled",
        ),
        false,
      );
    } finally {
      setV3MasterSinkSingleton(null);
    }
  });

  test("browser Stop does not hide a real CCB error after the null-stop diagnostic", async () => {
    const captured = makeCapturingSink();
    setV3MasterSinkSingleton(captured.sink);
    try {
      const sm = new SessionManager(makeConfigStub());
      const events: SessionStreamEvent[] = [];
      let startedResolve!: () => void;
      const started = new Promise<void>((resolve) => {
        startedResolve = resolve;
      });
      const runner = new FakeCcbRunner((r) => {
        setImmediate(() => {
          r.text("partial answer before upstream failure");
          startedResolve();
        });
      });
      runner.interrupt = () => {
        setImmediate(() => {
          runner.result({
            is_error: true,
            subtype: "error_during_execution",
            errors: [
              "[ede_diagnostic] result_type=user last_content_type=n/a stop_reason=null",
              "Error: upstream request failed",
            ],
            usage: { input_tokens: 11, output_tokens: 2 },
          });
        });
        return true;
      };
      const session = makeSession(runner, {
        channel: "webchat",
        userId: "user-1",
      } as Partial<AgentSession>);
      (sm as unknown as { sessions: Map<string, AgentSession> }).sessions.set(
        session.sessionKey,
        session,
      );

      const completion = runOneTurn(sm, session, events);
      await started;
      assert.equal(sm.interrupt(session.sessionKey, "user"), true);
      await completion;
      await sm.awaitPendingPersistence();

      assert.equal(captured.payloads.length, 1);
      const payload = captured.payloads[0]!;
      assert.equal(payload.status, "crashed");
      assert.equal(payload.errorCode, "upstream_failed");
      assert.equal(
        payload.errorDetail,
        '{"subtype":"error_during_execution","errors":["[ede_diagnostic] result_type=user last_content_type=n/a stop_reason=null","Error: upstream request failed"]}',
      );
      assert.ok(
        events.some(
          (event) => event.kind === "error" && event.error.includes("upstream request failed"),
        ),
      );
      assert.equal(
        events.some(
          (event) => event.kind === "error" && event.errorCode === "user_cancelled",
        ),
        false,
      );
    } finally {
      setV3MasterSinkSingleton(null);
    }
  });

  test("browser Stop racing a natural end_turn keeps the single completed tape", async () => {
    const captured = makeCapturingSink();
    setV3MasterSinkSingleton(captured.sink);
    try {
      const sm = new SessionManager(makeConfigStub());
      const events: SessionStreamEvent[] = [];
      let startedResolve!: () => void;
      const started = new Promise<void>((resolve) => {
        startedResolve = resolve;
      });
      const runner = new FakeCcbRunner((r) => {
        setImmediate(() => {
          r.text("answer at completion boundary");
          startedResolve();
        });
      });
      let interruptCalls = 0;
      runner.interrupt = () => {
        interruptCalls += 1;
        setImmediate(() => {
          runner.result({
            stop_reason: "end_turn",
            usage: { input_tokens: 4, output_tokens: 2 },
          });
        });
        return true;
      };
      const session = makeSession(runner, {
        channel: "webchat",
        userId: "user-1",
      } as Partial<AgentSession>);
      (sm as unknown as { sessions: Map<string, AgentSession> }).sessions.set(
        session.sessionKey,
        session,
      );

      const completion = runOneTurn(sm, session, events);
      await started;
      assert.equal(sm.interrupt(session.sessionKey, "user"), true);
      await completion;
      await sm.awaitPendingPersistence();

      assert.equal(interruptCalls, 1);
      assert.equal(captured.payloads.length, 1);
      assert.equal(captured.payloads[0]!.status, "completed");
      assert.equal(captured.payloads[0]!.errorCode, undefined);
      assert.equal(captured.payloads[0]!.text, "answer at completion boundary");
    } finally {
      setV3MasterSinkSingleton(null);
    }
  });

  test("browser Stop escalation maps a forced generic error to USER_CANCELLED", async () => {
    const captured = makeCapturingSink();
    setV3MasterSinkSingleton(captured.sink);
    try {
      const sm = new SessionManager(makeConfigStub());
      (sm as unknown as { _terminalRequestGraceMs: number })._terminalRequestGraceMs = 5;
      const events: SessionStreamEvent[] = [];
      const dispatchId = "33333333-3333-4333-8333-333333333333";
      let startedResolve!: () => void;
      const started = new Promise<void>((resolve) => {
        startedResolve = resolve;
      });
      let session!: AgentSession;
      const runner = new FakeCcbRunner((r) => {
        setImmediate(() => {
          r.text("partial output before forced shutdown");
          startedResolve();
        });
      });
      let interruptCalls = 0;
      runner.interrupt = () => {
        interruptCalls += 1;
        return false;
      };
      let shutdownCalls = 0;
      runner.shutdown = async () => {
        shutdownCalls += 1;
        session.runner.emit("billing", {
          requestId: "req-unit",
          engineSessionId: `oceng-${"f".repeat(48)}`,
          status: "error",
          terminalCode: "CODEX_ERROR",
          durationMs: 5_001,
          usage: { input_tokens: 11, output_tokens: 5 },
        });
        runner.result({
          is_error: true,
          result: "codex app-server exited code=0 signal=",
          usage: { input_tokens: 11, output_tokens: 5 },
        });
      };
      session = makeSession(runner, {
        channel: "webchat",
        userId: "user-1",
        _currentDispatch: {
          userId: "user-1",
          sessionId: "engine-peer",
          clientMessageId: "msg-stop-forced-error",
          dispatchId,
          attemptNo: 1,
        },
      } as Partial<AgentSession>);
      (sm as unknown as { sessions: Map<string, AgentSession> }).sessions.set(
        session.sessionKey,
        session,
      );

      const completion = runOneTurn(sm, session, events);
      await started;
      assert.equal(sm.interrupt(session.sessionKey, "user"), true);
      await completion;
      await sm.awaitPendingPersistence();

      assert.equal(interruptCalls, 1);
      assert.equal(shutdownCalls, 1);
      assert.equal(captured.payloads.length, 1);
      const payload = captured.payloads[0]!;
      assert.equal(payload.status, "interrupted");
      assert.equal(payload.errorCode, "USER_CANCELLED");
      assert.equal(payload.text, "partial output before forced shutdown");
      assert.equal(payload.dispatchId, dispatchId);
      assert.equal(payload.attemptNo, 1);
      assert.deepEqual(payload.usage, {
        inputTokens: 11,
        outputTokens: 5,
        cacheReadTokens: 0,
        cacheCreationTokens: 0,
        totalTokens: 16,
        turn: 1,
      });
      assert.equal(payload.engineBilling?.terminalCode, "USER_CANCELLED");
    } finally {
      setV3MasterSinkSingleton(null);
    }
  });

  test("browser Stop escalation still preserves a late natural end_turn", async () => {
    const captured = makeCapturingSink();
    setV3MasterSinkSingleton(captured.sink);
    try {
      const sm = new SessionManager(makeConfigStub());
      (sm as unknown as { _terminalRequestGraceMs: number })._terminalRequestGraceMs = 5;
      const events: SessionStreamEvent[] = [];
      let startedResolve!: () => void;
      const started = new Promise<void>((resolve) => {
        startedResolve = resolve;
      });
      const runner = new FakeCcbRunner((r) => {
        setImmediate(() => {
          r.text("answer at the escalation boundary");
          startedResolve();
        });
      });
      let interruptCalls = 0;
      runner.interrupt = () => {
        interruptCalls += 1;
        return false;
      };
      let shutdownCalls = 0;
      runner.shutdown = async () => {
        shutdownCalls += 1;
        runner.result({
          stop_reason: "end_turn",
          usage: { input_tokens: 6, output_tokens: 3 },
        });
      };
      const session = makeSession(runner, {
        channel: "webchat",
        userId: "user-1",
      } as Partial<AgentSession>);
      (sm as unknown as { sessions: Map<string, AgentSession> }).sessions.set(
        session.sessionKey,
        session,
      );

      const completion = runOneTurn(sm, session, events);
      await started;
      assert.equal(sm.interrupt(session.sessionKey, "user"), true);
      await completion;
      await sm.awaitPendingPersistence();

      assert.equal(interruptCalls, 1);
      assert.equal(shutdownCalls, 1);
      assert.equal(captured.payloads.length, 1);
      assert.equal(captured.payloads[0]!.status, "completed");
      assert.equal(captured.payloads[0]!.errorCode, undefined);
      assert.equal(captured.payloads[0]!.text, "answer at the escalation boundary");
    } finally {
      setV3MasterSinkSingleton(null);
    }
  });

  test("browser Stop does not override an authoritative CCB refusal terminal", async () => {
    const captured = makeCapturingSink();
    setV3MasterSinkSingleton(captured.sink);
    try {
      const sm = new SessionManager(makeConfigStub());
      (sm as unknown as { _terminalRequestGraceMs: number })._terminalRequestGraceMs = 5;
      const events: SessionStreamEvent[] = [];
      let startedResolve!: () => void;
      const started = new Promise<void>((resolve) => {
        startedResolve = resolve;
      });
      let session!: AgentSession;
      const runner = new FakeCcbRunner((r) => {
        setImmediate(() => {
          r.text("partial output before an unrelated failure");
          startedResolve();
        });
      });
      runner.interrupt = () => false;
      runner.shutdown = async () => {
        session.runner.emit("billing", {
          requestId: "req-unit",
          engineSessionId: `oceng-${"e".repeat(48)}`,
          status: "error",
          terminalCode: "CODEX_ERROR",
          durationMs: 5_001,
          usage: { input_tokens: 8, output_tokens: 2 },
        });
        runner.result({
          is_error: true,
          subtype: "error_during_execution",
          errors: ["Error: Request was aborted."],
          stop_reason: "refusal",
          usage: { input_tokens: 8, output_tokens: 2 },
        });
      };
      session = makeSession(runner, {
        channel: "webchat",
        userId: "user-1",
      } as Partial<AgentSession>);
      (sm as unknown as { sessions: Map<string, AgentSession> }).sessions.set(
        session.sessionKey,
        session,
      );

      const completion = runOneTurn(sm, session, events);
      await started;
      assert.equal(sm.interrupt(session.sessionKey, "user"), true);
      await completion;
      await sm.awaitPendingPersistence();

      assert.equal(captured.payloads.length, 1);
      assert.equal(captured.payloads[0]!.status, "crashed");
      assert.equal(captured.payloads[0]!.errorCode, "ENGINE_ERROR");
      assert.equal(
        captured.payloads[0]!.errorDetail,
        '{"subtype":"error_during_execution","errors":["Error: Request was aborted."]}',
      );
      assert.equal(captured.payloads[0]!.engineBilling?.terminalCode, "CODEX_ERROR");
    } finally {
      setV3MasterSinkSingleton(null);
    }
  });

  test("browser Stop fallback kills and persists partial usage with dispatch identity", async () => {
    const captured = makeCapturingSink();
    setV3MasterSinkSingleton(captured.sink);
    try {
      const sm = new SessionManager(makeConfigStub());
      const events: SessionStreamEvent[] = [];
      const dispatchId = "22222222-2222-4222-8222-222222222222";
      let startedResolve!: () => void;
      const started = new Promise<void>((resolve) => {
        startedResolve = resolve;
      });
      let session!: AgentSession;
      const runner = new FakeCcbRunner((r) => {
        setImmediate(() => {
          r.text("partial output before fallback");
          startedResolve();
        });
      });
      let interruptCalls = 0;
      runner.interrupt = () => {
        interruptCalls += 1;
        return false;
      };
      let shutdownCalls = 0;
      runner.shutdown = async () => {
        shutdownCalls += 1;
        session.runner.emit("billing", {
          requestId: "req-unit",
          engineSessionId: `oceng-${"e".repeat(48)}`,
          status: "error",
          terminalCode: "CODEX_ERROR",
          durationMs: 5_001,
          usage: { input_tokens: 9, output_tokens: 4 },
        });
      };
      session = makeSession(runner, {
        channel: "webchat",
        userId: "user-1",
        _currentDispatch: {
          userId: "user-1",
          sessionId: "engine-peer",
          clientMessageId: "msg-stop-fallback",
          dispatchId,
          attemptNo: 1,
        },
      } as Partial<AgentSession>);
      (sm as unknown as { sessions: Map<string, AgentSession> }).sessions.set(
        session.sessionKey,
        session,
      );

      const completion = runOneTurn(sm, session, events);
      await started;
      assert.equal(sm.interrupt(session.sessionKey, "user"), true);
      await completion;
      await sm.awaitPendingPersistence();

      assert.equal(interruptCalls, 1);
      assert.equal(shutdownCalls, 1);
      assert.equal(captured.payloads.length, 1);
      const payload = captured.payloads[0]!;
      assert.equal(payload.status, "interrupted");
      assert.equal(payload.errorCode, "USER_CANCELLED");
      assert.equal(payload.text, "partial output before fallback");
      assert.equal(payload.dispatchId, dispatchId);
      assert.equal(payload.attemptNo, 1);
      assert.deepEqual(payload.usage, {
        inputTokens: 9,
        outputTokens: 4,
        cacheReadTokens: 0,
        cacheCreationTokens: 0,
        totalTokens: 13,
        turn: 1,
      });
      assert.equal(payload.engineBilling?.terminalCode, "USER_CANCELLED");
    } finally {
      setV3MasterSinkSingleton(null);
    }
  });

  for (const [status, exit, expectedReason] of [
    ["crashed", { code: 1, signal: null, crashed: true }, "code 1"],
    ["interrupted", { code: null, signal: "SIGTERM", crashed: true }, "SIGTERM"],
  ] as const) {
    test(`queued ${status} tape is not exposed as a terminal reply before master ACK`, async () => {
      const captured = makeCapturingSink({
        ok: false,
        queued: true,
        errorClass: "transient",
      });
      setV3MasterSinkSingleton(captured.sink);
      try {
        const sm = new SessionManager(makeConfigStub());
        const events: SessionStreamEvent[] = [];
        const runner = new FakeCcbRunner((r) => {
          setImmediate(() => {
            r.text(`partial ${status}`);
            r.emitExit(exit);
          });
        });
        const session = makeSession(runner, {
          channel: "webchat",
          userId: "user-queued",
        } as Partial<AgentSession>);

        await runOneTurn(sm, session, events);

        assert.equal(captured.payloads.length, 1);
        assert.equal(captured.payloads[0].status, status);
        assert.equal(captured.payloads[0].text, `partial ${status}`);
        assert.ok(captured.payloads[0].runtimeEvents?.some((event) =>
          (event.payload as { type?: unknown }).type === "terminal_error"));
        assert.equal(
          events.some((event) =>
            (event.kind === "error" && event.error.includes(expectedReason)) ||
            event.kind === "final"),
          false,
          "locally queued data is not an authoritative terminal ACK",
        );
        await sm.awaitPendingPersistence();
      } finally {
        setV3MasterSinkSingleton(null);
      }
    });
  }

  test("completed structured-only turn persists every plan/goal update", async () => {
    const captured = makeCapturingSink();
    setV3MasterSinkSingleton(captured.sink);
    try {
      const sm = new SessionManager(makeConfigStub());
      const events: SessionStreamEvent[] = [];
      const runner = new FakeCcbRunner((r) => {
        setImmediate(() => {
          r.plan({ blockId: "plan-only", text: "draft", partial: true });
          r.plan({ blockId: "plan-only", text: "final", partial: false });
          r.goal({ blockId: "goal-only", objective: "done", status: "complete" });
          r.result({ stop_reason: "end_turn" });
        });
      });
      const session = makeSession(runner, {
        channel: "webchat",
        userId: "user-1",
      } as Partial<AgentSession>);

      await runOneTurn(sm, session, events);

      assert.equal(captured.payloads.length, 1);
      assert.equal(captured.payloads[0].status, "completed");
      assert.equal(captured.payloads[0].text, EMPTY_COMPLETED_TURN_NOTICE);
      assert.deepEqual(
        captured.payloads[0].structuredBlocks?.map((block) => block.kind),
        ["plan", "plan", "goal"],
      );
      assert.ok(events.some((event) => event.kind === "final"));
    } finally {
      setV3MasterSinkSingleton(null);
    }
  });

  test("error-only paid result persists the complete error and raw runtime events", async () => {
    const captured = makeCapturingSink();
    setV3MasterSinkSingleton(captured.sink);
    try {
      const sm = new SessionManager(makeConfigStub());
      const events: SessionStreamEvent[] = [];
      const hugeDetail = `provider-detail:${"故障字段".repeat(30_000)}`;
      const resultPayload = {
        is_error: true,
        subtype: "error_during_execution",
        result: hugeDetail,
        errors: [hugeDetail, { future: { nested: [1, 2, 3] } }],
        stop_reason: "refusal",
      };
      const runner = new FakeCcbRunner((r) => {
        setImmediate(() => {
          r.msg({
            type: "assistant_error",
            error: { code: "UPSTREAM_EXACT", detail: hugeDetail },
            futureField: { keep: true },
          });
          r.result(resultPayload);
        });
      });
      const session = makeSession(runner, {
        channel: "webchat",
        userId: "user-1",
      } as Partial<AgentSession>);

      await runOneTurn(sm, session, events);

      assert.equal(captured.payloads.length, 1);
      const payload = captured.payloads[0]!;
      assert.equal(payload.status, "crashed");
      assert.equal(payload.text, "");
      assert.equal(
        payload.errorDetail,
        JSON.stringify({
          subtype: resultPayload.subtype,
          result: hugeDetail,
          errors: resultPayload.errors,
        }),
      );
      assert.deepEqual(
        payload.runtimeEvents?.map((event) => event.payload),
        [
          {
            type: "assistant_error",
            error: { code: "UPSTREAM_EXACT", detail: hugeDetail },
            futureField: { keep: true },
          },
          {
            type: "result",
            total_cost_usd: 0,
            usage: {},
            ...resultPayload,
          },
        ],
      );
      const terminalErrors = events.filter((event) => event.kind === "error");
      assert.equal(terminalErrors.length, 1,
        "INC-20261019-RECOVERABLE-ERROR-RED-CARD: terminal failure publishes exactly one error");
      assert.equal(terminalErrors[0]?.kind === "error" && terminalErrors[0].error, payload.errorDetail,
        "error-only result must remain visible live and after refresh");
    } finally {
      setV3MasterSinkSingleton(null);
    }
  });

  test("INC-20261019-RECOVERABLE-ERROR-RED-CARD: native diagnostic followed by success never publishes an error", async () => {
    const captured = makeCapturingSink();
    setV3MasterSinkSingleton(captured.sink);
    try {
      const sm = new SessionManager(makeConfigStub());
      const events: SessionStreamEvent[] = [];
      const runner = new FakeCcbRunner((r) => setImmediate(() => {
        r.msg({ type: "assistant_error", error: "BOX_REPLAY_UNAVAILABLE: recovered inside engine" });
        r.text("task completed");
        r.result();
      }));
      await runOneTurn(sm, makeSession(runner, { channel: "webchat", userId: "user-1" }), events);
      assert.equal(events.filter((event) => event.kind === "error").length, 0);
      assert.equal(events.filter((event) => event.kind === "final").length, 1);
      assert.equal(captured.payloads.length, 1);
      assert.equal(captured.payloads[0]!.errorCode, undefined);
      assert.ok(captured.payloads[0]!.runtimeEvents?.some((event) =>
        (event.payload as { type?: string }).type === "assistant_error"), "raw diagnostic stays durable");
    } finally { setV3MasterSinkSingleton(null); }
  });

  test("审计 R3:runner result 帧带 errorClass → sessionManager onEvent kind:'error' 透传同值(链路不再断)", async () => {
    const captured = makeCapturingSink();
    setV3MasterSinkSingleton(captured.sink);
    try {
      const sm = new SessionManager(makeConfigStub());
      const events: SessionStreamEvent[] = [];
      // 底座在 result 帧上带结构化 errorClass(codex runner 现场 classifyRunError
      // 产物;此处用 FakeCcbRunner 把同形字段注入 result,驱动 parser→adapter→
      // sessionManager 全链路)。
      const runner = new FakeCcbRunner((r) => {
        setImmediate(() => {
          r.result({
            is_error: true,
            subtype: "error_during_execution",
            result: "the model is at capacity, retry later",
            errorClass: "model_capacity",
          });
        });
      });
      const session = makeSession(runner, {
        channel: "webchat",
        userId: "user-1",
      } as Partial<AgentSession>);

      await runOneTurn(sm, session, events);

      const errEvent = events.find(
        (e): e is Extract<SessionStreamEvent, { kind: "error" }> => e.kind === "error",
      );
      assert.ok(errEvent, "error 事件必须发出");
      // 修复前:TurnResult / buildTurnSummary 都不复制 errorClass → 这里恒 undefined。
      assert.equal(
        errEvent.errorClass,
        "model_capacity",
        "runner 预分类 errorClass 必须原样贯通到 onEvent(TurnResult→TurnSummary→finalizeTurn 链路)",
      );
    } finally {
      setV3MasterSinkSingleton(null);
    }
  });

  test("Cursor context_too_long tape errorCode survives washed errorDetail", async () => {
    const captured = makeCapturingSink();
    setV3MasterSinkSingleton(captured.sink);
    try {
      const sm = new SessionManager(makeConfigStub());
      const events: SessionStreamEvent[] = [];
      const runner = new FakeCcbRunner((r) => {
        setImmediate(() => {
          r.result({
            is_error: true,
            subtype: "error_during_execution",
            result: "Cursor CLI failed",
            errorClass: "context_too_long",
          });
        });
      });
      const session = makeSession(runner, {
        channel: "webchat",
        userId: "user-1",
        providerTag: "cursor",
      } as Partial<AgentSession>);

      await runOneTurn(sm, session, events);
      await sm.awaitPendingPersistence();

      assert.equal(captured.payloads.length, 1);
      assert.equal(captured.payloads[0]!.errorCode, "context_too_long");
      assert.match(captured.payloads[0]!.errorDetail ?? "", /Cursor CLI failed/);
    } finally {
      setV3MasterSinkSingleton(null);
    }
  });

  test("Codex context_too_long 终态清掉 native resume,下一轮不复用已耗尽 thread", async () => {
    const captured = makeCapturingSink();
    setV3MasterSinkSingleton(captured.sink);
    try {
      const sm = new SessionManager(makeConfigStub());
      const internals = sm as unknown as {
        _resumeMap: Map<string, string>;
        _resumeMapTimestamps: Map<string, number>;
        _resumeMapProvider: Map<string, string>;
        _resumeMapLastCost: Map<string, number>;
        _saveResumeMap: () => void;
      };
      internals._saveResumeMap = () => {};
      const events: SessionStreamEvent[] = [];
      const runner = new FakeCcbRunner((r) => {
        setImmediate(() => {
          r.result({
            is_error: true,
            subtype: "error_during_execution",
            result: "Codex ran out of room in the model's context window.",
            errorClass: "context_too_long",
          });
        });
      });
      const session = makeSession(runner, {
        channel: "webchat",
        userId: "user-1",
        providerTag: "codex",
        ccbSessionId: "thread-full-1",
        _historicalContextInjected: true,
        _historicalContextInjectedKey: "master:srv-peer-main-t8",
      } as Partial<AgentSession>);
      internals._resumeMap.set(session.sessionKey, "thread-full-1");
      internals._resumeMapTimestamps.set(session.sessionKey, Date.now());
      internals._resumeMapProvider.set(session.sessionKey, "codex");
      internals._resumeMapLastCost.set(session.sessionKey, 1);

      let shutdowns = 0;
      session.runner.shutdown = async () => { shutdowns += 1; };
      let clears = 0;
      const originalClear = session.runner.clearSessionId.bind(session.runner);
      session.runner.clearSessionId = () => {
        clears += 1;
        originalClear();
      };

      await runOneTurn(sm, session, events);

      assert.equal(shutdowns, 1);
      assert.equal(clears, 1);
      assert.equal(session.ccbSessionId, null);
      assert.equal(internals._resumeMap.has(session.sessionKey), false);
      assert.equal(internals._resumeMapTimestamps.has(session.sessionKey), false);
      assert.equal(internals._resumeMapProvider.has(session.sessionKey), false);
      assert.equal(internals._resumeMapLastCost.has(session.sessionKey), false);
      assert.equal(session._historicalContextInjected, false);
      assert.equal(session._historicalContextInjectedKey, undefined);
      assert.ok(
        events.some((event) =>
          event.kind === "error" && event.errorClass === "context_too_long"),
      );
    } finally {
      setV3MasterSinkSingleton(null);
    }
  });

  test("跨 agent master 历史缺口先废弃 Codex native resume,再向新 thread 注入历史", async () => {
    const sm = new SessionManager(makeConfigStub());
    const internals = sm as unknown as {
      _resumeMap: Map<string, string>;
      _resumeMapTimestamps: Map<string, number>;
      _resumeMapProvider: Map<string, string>;
      _resumeMapLastCost: Map<string, number>;
      _saveResumeMap: () => void;
      runOneTurnWithRetry: (
        session: AgentSession,
        payload: string,
        ...rest: unknown[]
      ) => Promise<void>;
    };
    internals._saveResumeMap = () => {};
    const runner = new FakeCcbRunner(() => {});
    const session = makeSession(runner, {
      channel: "webchat",
      peerId: "cross-agent-peer",
      providerTag: "codex",
      ccbSessionId: "thread-before-gap",
      turns: 1,
      _historicalContextInjected: true,
      _historicalContextInjectedKey: "master:srv-cross-agent-peer-codex-t7",
    } as Partial<AgentSession>);
    internals._resumeMap.set(session.sessionKey, "thread-before-gap");
    internals._resumeMapTimestamps.set(session.sessionKey, Date.now());
    internals._resumeMapProvider.set(session.sessionKey, "codex");
    internals._resumeMapLastCost.set(session.sessionKey, 1);

    let shutdowns = 0;
    session.runner.shutdown = async () => { shutdowns += 1; };
    let clears = 0;
    const originalClear = session.runner.clearSessionId.bind(session.runner);
    session.runner.clearSessionId = () => {
      clears += 1;
      originalClear();
    };
    let submittedPayload = "";
    internals.runOneTurnWithRetry = async (_session, payload) => {
      submittedPayload = payload;
    };

    await sm.submit(
      session,
      "继续刚才的回答",
      () => {},
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      {
        historicalMessages: [
          { role: "user", id: "u-1", text: "问题" },
          {
            role: "assistant",
            id: "srv-cross-agent-peer-office-assistant-t8",
            text: "另一个 agent 的最新回答",
          },
        ],
      },
    );

    assert.equal(shutdowns, 1);
    assert.equal(clears, 1);
    assert.equal(session.ccbSessionId, null);
    assert.equal(internals._resumeMap.has(session.sessionKey), false);
    assert.equal(internals._resumeMapProvider.has(session.sessionKey), false);
    assert.match(submittedPayload, /另一个 agent 的最新回答/);
    assert.match(submittedPayload, /<current_user_message>\n继续刚才的回答/);
    assert.equal(
      session._historicalContextInjectedKey,
      "master:srv-cross-agent-peer-office-assistant-t8",
    );
  });

  test("fresh Cursor switch consumes an empty first rebuild attempt so routine replay stays silent", async () => {
    const sm = new SessionManager(makeConfigStub());
    const runner = new FakeCcbRunner(() => {});
    const session = makeSession(runner, {
      sessionKey: "agent:main:webchat:dm:cursor-empty-notice",
      channel: "webchat",
      peerId: "cursor-empty-notice",
      providerTag: "cursor",
      ccbSessionId: null,
      _contextRebuildNotice: "engine-switch",
    } as Partial<AgentSession>);
    Object.assign(session.runner.capabilities, {
      historyMode: "stateless-replay",
      maxPromptBytes: 96 * 1024,
    });
    const payloads: string[] = [];
    const notices: number[] = [];
    const internals = sm as unknown as {
      runOneTurnWithRetry: (
        session: AgentSession,
        payload: string,
        ...rest: unknown[]
      ) => Promise<void>;
    };
    internals.runOneTurnWithRetry = async (_session, payload) => {
      payloads.push(payload);
    };

    const first = "remember teal-comet";
    await sm.submit(
      session,
      first,
      () => {},
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      {
        historicalMessages: [
          { role: "user", id: "client-first", text: first, status: "sending" },
        ],
        emitContextRebuilt: ({ messageCount }) => notices.push(messageCount),
      },
    );

    assert.equal(payloads[0], first);
    assert.equal(session._contextRebuildNotice, undefined);
    assert.equal(notices.length, 0);

    const second = "what was the code";
    await sm.submit(
      session,
      second,
      () => {},
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      {
        historicalMessages: [
          { role: "user", id: "client-first", text: first, status: "completed" },
          {
            role: "assistant",
            id: `srv-${session.peerId}-${session.agentId}-t1`,
            text: "saved teal-comet",
            status: "completed",
          },
          { role: "user", id: "client-second", text: second, status: "sending" },
        ],
        emitContextRebuilt: ({ messageCount }) => notices.push(messageCount),
      },
    );

    assert.match(payloads[1]!, /<openclaude_previous_context_json>/);
    assert.match(payloads[1]!, /saved teal-comet/);
    assert.match(payloads[1]!, /what was the code/);
    assert.equal(notices.length, 0);
    assert.equal(session._contextRebuildNotice, undefined);
  });

  test("stateless replay preserves a rebuild notice when eligible history cannot fit", async () => {
    const sm = new SessionManager(makeConfigStub());
    const runner = new FakeCcbRunner(() => {});
    const session = makeSession(runner, {
      sessionKey: "agent:main:webchat:dm:cursor-cap-notice",
      channel: "webchat",
      peerId: "cursor-cap-notice",
      providerTag: "cursor",
      ccbSessionId: null,
      _contextRebuildNotice: "engine-switch",
    } as Partial<AgentSession>);
    Object.assign(session.runner.capabilities, {
      historyMode: "stateless-replay",
      maxPromptBytes: 32,
    });
    const payloads: string[] = [];
    const internals = sm as unknown as {
      runOneTurnWithRetry: (
        session: AgentSession,
        payload: string,
        ...rest: unknown[]
      ) => Promise<void>;
    };
    internals.runOneTurnWithRetry = async (_session, payload) => {
      payloads.push(payload);
    };

    await sm.submit(
      session,
      "continue",
      () => {},
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      {
        historicalMessages: [{
          role: "assistant",
          id: `srv-${session.peerId}-${session.agentId}-t1`,
          text: "eligible history",
        }],
      },
    );

    assert.equal(payloads[0], "continue");
    assert.equal(session._contextRebuildNotice, "engine-switch");
  });

  test("native rebuild emits once and consumes its explicit notice", async () => {
    const sm = new SessionManager(makeConfigStub());
    const runner = new FakeCcbRunner(() => {});
    const session = makeSession(runner, {
      sessionKey: "agent:main:webchat:dm:native-notice-once",
      channel: "webchat",
      peerId: "native-notice-once",
      ccbSessionId: null,
      _contextRebuildNotice: "native-resume-loss",
    } as Partial<AgentSession>);
    const payloads: string[] = [];
    const notices: number[] = [];
    const internals = sm as unknown as {
      runOneTurnWithRetry: (
        session: AgentSession,
        payload: string,
        ...rest: unknown[]
      ) => Promise<void>;
    };
    internals.runOneTurnWithRetry = async (_session, payload) => {
      payloads.push(payload);
    };
    const historicalMessages = [
      { role: "user", id: "native-u1", text: "remember amber-river" },
      {
        role: "assistant",
        id: `srv-${session.peerId}-${session.agentId}-t1`,
        text: "saved amber-river",
      },
    ];

    for (const input of ["continue once", "continue twice"]) {
      await sm.submit(
        session,
        input,
        () => {},
        undefined,
        undefined,
        undefined,
        undefined,
        undefined,
        {
          historicalMessages,
          emitContextRebuilt: ({ messageCount }) => notices.push(messageCount),
        },
      );
    }

    assert.match(payloads[0]!, /saved amber-river/);
    assert.equal(payloads[1], "continue twice");
    assert.deepEqual(notices, [2]);
    assert.equal(session._contextRebuildNotice, undefined);
  });

  test("runner error waits for drained late output instead of freezing an early partial", { timeout: 5_000 }, async (t) => {
    const captured = makeCapturingSink();
    setV3MasterSinkSingleton(captured.sink);
    t.mock.timers.enable({ apis: ["setTimeout"] });
    try {
      const sm = new SessionManager(makeConfigStub());
      const events: SessionStreamEvent[] = [];
      const runner = new FakeCcbRunner((r) => {
        setImmediate(() => {
          r.emit("error", new Error("pipe reported failure before close"));
          r.text("late bytes still in stdout");
          r.result({ stop_reason: "end_turn", usage: { output_tokens: 5 } });
        });
      });
      const session = makeSession(runner, {
        channel: "webchat",
        userId: "user-1",
      } as Partial<AgentSession>);

      await runOneTurn(sm, session, events);
      let persistenceDrained = false;
      const drain = sm.awaitPendingPersistence().then(() => { persistenceDrained = true; });
      await Promise.resolve();
      assert.equal(persistenceDrained, false, "actual tracked200ms callback must still be pending");
      t.mock.timers.tick(200);
      await drain;
      assert.equal(persistenceDrained, true);

      assert.equal(captured.payloads.length, 1);
      assert.equal(captured.payloads[0]!.status, "completed");
      assert.equal(captured.payloads[0]!.text, "late bytes still in stdout");
      assert.ok(
        captured.payloads[0]!.runtimeEvents?.some((event) =>
          (event.payload as { type?: unknown }).type === "terminal_error" &&
          (event.payload as { code?: unknown }).code === "RUNNER_CRASHED" &&
          (event.payload as { detail?: unknown }).detail === "pipe reported failure before close"
        ),
      );
    } finally {
      t.mock.timers.reset();
      setV3MasterSinkSingleton(null);
    }
  });

  // OCV5-439: the wait after a runner error belongs to a tracked persistence
  // (awaitPendingPersistence / shutdownAll wait on it). An unref'd timer there
  // let the process leave before RUNNER_CRASHED was written whenever nothing
  // else held the event loop.
  test("OCV5-439: the RUNNER_CRASHED wait after a runner error holds the event loop until the terminal is written", async () => {
    const captured = makeCapturingSink();
    setV3MasterSinkSingleton(captured.sink);
    const realSetTimeout = globalThis.setTimeout;
    const unrefDelays: number[] = [];
    globalThis.setTimeout = ((fn: (...args: unknown[]) => void, ms?: number, ...rest: unknown[]) => {
      const handle = realSetTimeout(fn, ms, ...rest);
      const unref = handle.unref.bind(handle);
      handle.unref = () => {
        unrefDelays.push(ms ?? 0);
        return unref();
      };
      return handle;
    }) as typeof setTimeout;
    try {
      const sm = new SessionManager(makeConfigStub());
      (sm as unknown as { _terminalRequestGraceMs: number })._terminalRequestGraceMs = 5;
      const runner = new FakeCcbRunner((r) => {
        setImmediate(() => r.emit("error", new Error("pipe broke mid-turn")));
      });
      const session = makeSession(runner, {
        channel: "webchat",
        userId: "user-1",
      } as Partial<AgentSession>);

      await runOneTurn(sm, session, []);
      await sm.awaitPendingPersistence();

      assert.equal(unrefDelays.includes(200), false, "the tracked 200 ms wait keeps the event loop alive");
      assert.equal(captured.payloads.length, 1);
      assert.equal(captured.payloads[0]!.status, "crashed");
      assert.equal(captured.payloads[0]!.errorCode, "RUNNER_CRASHED");
      assert.match(captured.payloads[0]!.errorDetail ?? "", /pipe broke mid-turn/);
    } finally {
      globalThis.setTimeout = realSetTimeout;
      setV3MasterSinkSingleton(null);
    }
  });

  test("submit failure persists the canonical RUNNER_CRASHED recovery code", async () => {
    const captured = makeCapturingSink();
    setV3MasterSinkSingleton(captured.sink);
    try {
      const sm = new SessionManager(makeConfigStub());
      (sm as unknown as { _terminalRequestGraceMs: number })._terminalRequestGraceMs = 5;
      const runner = new FakeCcbRunner(() => {
        throw new Error("stdin closed before submit");
      });
      const session = makeSession(runner, {
        channel: "webchat",
        userId: "user-1",
      } as Partial<AgentSession>);

      await runOneTurn(sm, session, []);
      await sm.awaitPendingPersistence();

      assert.equal(captured.payloads.length, 1);
      assert.equal(captured.payloads[0]!.status, "crashed");
      assert.equal(captured.payloads[0]!.errorCode, "RUNNER_CRASHED");
      assert.match(captured.payloads[0]!.errorDetail ?? "", /stdin closed before submit/);
    } finally {
      setV3MasterSinkSingleton(null);
    }
  });

  test("crash partial 后下一次 submit 使用新 turnIndex/turnKey，不复用 immutable tape identity", async () => {
    const captured = makeCapturingSink();
    setV3MasterSinkSingleton(captured.sink);
    try {
      let submits = 0;
      const sm = new SessionManager(makeConfigStub());
      const runner = new FakeCcbRunner((r) => {
        submits++;
        setImmediate(() => {
          if (submits === 1) {
            r.text("first partial");
            r.emitExit({ code: 1, signal: null, crashed: true });
          } else {
            r.text("second complete");
            r.result({ stop_reason: "end_turn" });
          }
        });
      });
      const session = makeSession(runner, {
        channel: "webchat",
        userId: "user-1",
      } as Partial<AgentSession>);

      await sm.submit(session, "first", () => {}, undefined, undefined, "req-first");
      await sm.submit(session, "second", () => {}, undefined, undefined, "req-second");

      assert.equal(captured.payloads.length, 2);
      const turnIndices = captured.payloads.map((p) => p.turnIndex);
      assert.equal(turnIndices[1], turnIndices[0] + 1);
      assert.equal(session.turns, turnIndices[1]);
      assert.notEqual(captured.payloads[0].turnKey, captured.payloads[1].turnKey);
    } finally {
      setV3MasterSinkSingleton(null);
    }
  });

  test("stdout 已排空的 result+exit 边界只写 completed tape,不再竞态双写 partial", async () => {
    const captured = makeCapturingSink();
    setV3MasterSinkSingleton(captured.sink);
    try {
      const sm = new SessionManager(makeConfigStub());
      const events: SessionStreamEvent[] = [];
      const runner = new FakeCcbRunner((r) => {
        setImmediate(() => {
          r.text("complete at drained exit");
          r.result({ stop_reason: "end_turn" });
          r.emitExit({ code: 1, signal: null, crashed: true });
        });
      });
      const session = makeSession(runner, {
        channel: "webchat",
        userId: "user-1",
      } as Partial<AgentSession>);

      await runOneTurn(sm, session, events);
      await new Promise((resolve) => setTimeout(resolve, 200));
      assert.equal(captured.payloads.length, 1, "one logical turn has one terminal tape");
      assert.equal(captured.payloads[0].status, "completed");
      assert.equal(captured.payloads[0].text, "complete at drained exit");
    } finally {
      setV3MasterSinkSingleton(null);
    }
  });

  test("非 sink 白名单 channel:crash 只发错误帧,不落 sink", async () => {
    const captured = makeCapturingSink();
    setV3MasterSinkSingleton(captured.sink);
    try {
      const sm = new SessionManager(makeConfigStub());
      const events: SessionStreamEvent[] = [];
      const runner = new FakeCcbRunner((r) => {
        setImmediate(() => {
          r.text("cron partial");
          r.emitExit({ code: 137, signal: null, crashed: true });
        });
      });
      const session = makeSession(runner, { channel: "cron" } as Partial<AgentSession>);

      await runOneTurn(sm, session, events);
      assert.equal(captured.payloads.length, 0);
      assert.ok(events.some((e) => e.kind === "error"));
    } finally {
      setV3MasterSinkSingleton(null);
    }
  });
});

// ── A1 post-terminal bash_output_tail 折叠 ────────────────────────────────

describe("post-terminal tail folding (A1)", () => {
  const mkTail = (over: Record<string, unknown> = {}) => ({
    type: "system",
    subtype: "bash_output_tail",
    tool_use_id: "tool-bg",
    tail: "same output",
    total_bytes: 11,
    truncated_head: false,
    ...over,
  });

  /** 跑一个最小 turn:发起若干 bg Bash 工具(F3 tail 归属登记点)+ text + result,
   *  返回可继续注入这些工具 post-terminal tail 的句柄。 */
  async function runFoldTurn(
    sm: SessionManager,
    requestId: string,
    opts: { toolIds?: string[]; sessionOver?: Partial<AgentSession> } = {},
  ): Promise<{
    session: AgentSession;
    runner: FakeCcbRunner;
    events: SessionStreamEvent[];
  }> {
    const toolIds = opts.toolIds ?? ["tool-bg"];
    const events: SessionStreamEvent[] = [];
    const runner = new FakeCcbRunner((r) => {
      setImmediate(() => {
        // Bash tool_use → onToolUse 登记归属;bg bash 终态后继续 emit tail。
        for (const id of toolIds) r.toolPair(id, "Bash", `initial ${id}`);
        r.text("done");
        r.result({ stop_reason: "end_turn", usage: { output_tokens: 1 } });
      });
    });
    const session = makeSession(runner, {
      channel: "webchat",
      userId: "user-1",
      ...opts.sessionOver,
    });
    await sm.submit(session, "go", (e) => events.push(e), undefined, undefined, requestId);
    return { session, runner, events };
  }

  const flush = (sm: SessionManager, session: AgentSession): Promise<void> =>
    (sm as unknown as { _flushTailFolding: (s: AgentSession) => Promise<void> })._flushTailFolding(
      session,
    );

  const tailBlockCount = (events: SessionStreamEvent[]): number =>
    events.filter(
      (e) => e.kind === "block" && (e.block as { kind: string }).kind === "tool_output_tail",
    ).length;

  test("同 hash 连发 N 条:只落 1 条 continuation 且只转发 1 条 block", async () => {
    const captured = makeCapturingSink();
    setV3MasterSinkSingleton(captured.sink);
    try {
      const sm = new SessionManager(makeConfigStub());
      const { session, runner, events } = await runFoldTurn(sm, "e".repeat(32));
      const baseline = captured.payloads.length; // main turn tape

      runner.msg(mkTail()); // 首条 → 立即持久化
      await sm.awaitPendingPersistence();
      // 同内容连发 → 稳态早退丢弃(不落、不转、不进 durable 收集器)
      for (let i = 0; i < 4; i++) runner.msg(mkTail());
      await sm.awaitPendingPersistence();

      const tails = captured.payloads.slice(baseline);
      assert.equal(tails.length, 1, "同 hash 只持久化 1 条");
      assert.equal(tails[0].continuationOfTurnKey, captured.payloads[0].turnKey);
      assert.equal(tailBlockCount(events), 1, "只转发 1 条 tool_output_tail block");

      await flush(sm, session);
    } finally {
      setV3MasterSinkSingleton(null);
    }
  });

  test("A2 慢 ACK 期间的多流 backlog 合并成一条 continuation tape", async () => {
    const captured = makeDelayingSink(25);
    setV3MasterSinkSingleton(captured.sink);
    try {
      const sm = new SessionManager(makeConfigStub());
      const smAny = sm as unknown as { _tailFoldMinIntervalMs: number };
      smAny._tailFoldMinIntervalMs = 0;
      const { session, runner, events } = await runFoldTurn(sm, "2".repeat(32), {
        toolIds: ["batch-a", "batch-b", "batch-c"],
      });
      const baseline = captured.payloads.length;

      // 同一 tick 进队:旧实现会串行等 3 次 sink ACK;新实现用一条
      // continuation tape 持久化 3 个有序 runtimeEvents。
      for (const id of ["batch-a", "batch-b", "batch-c"]) {
        runner.msg(mkTail({ tool_use_id: id, tail: `tail-${id}` }));
      }
      await sm.awaitPendingPersistence();

      const tails = captured.payloads.slice(baseline);
      assert.equal(tails.length, 1, "backlog 只占一次 sink/finalize ACK");
      assert.deepEqual(
        tails[0].runtimeEvents?.map((event) =>
          (event.payload as { tail?: string }).tail,
        ),
        ["tail-batch-a", "tail-batch-b", "tail-batch-c"],
        "批内保持到达顺序",
      );
      assert.equal(tailBlockCount(events), 3, "ACK 后三条 live block 都转发");

      await flush(sm, session);
    } finally {
      setV3MasterSinkSingleton(null);
    }
  });

  test("内容变化但 <interval:trailing flush 恰一次(合并到最新一条)", async () => {
    const captured = makeCapturingSink();
    setV3MasterSinkSingleton(captured.sink);
    try {
      const sm = new SessionManager(makeConfigStub());
      // 缩短限频窗口,用真定时器 + 短 sleep 精确观察 trailing flush。
      (sm as unknown as { _tailFoldMinIntervalMs: number })._tailFoldMinIntervalMs = 40;
      const { session, runner } = await runFoldTurn(sm, "f".repeat(32));
      const baseline = captured.payloads.length;

      runner.msg(mkTail({ tail: "line-1", total_bytes: 1 })); // 立即落,锚定限频窗口
      runner.msg(mkTail({ tail: "line-2", total_bytes: 2 })); // 窗口内变化 → pending
      runner.msg(mkTail({ tail: "line-3", total_bytes: 3 }));
      runner.msg(mkTail({ tail: "line-4", total_bytes: 4 }));
      await sm.awaitPendingPersistence();
      assert.equal(captured.payloads.length - baseline, 1, "限频窗口内只先落 tail(1)");

      await new Promise((r) => setTimeout(r, 90)); // 等定时器到点
      await sm.awaitPendingPersistence();

      const tails = captured.payloads.slice(baseline);
      assert.equal(tails.length, 2, "trailing flush 恰一次");
      assert.deepEqual(
        tails.map((p) => (p.runtimeEvents?.[0].payload as { tail?: string }).tail),
        ["line-1", "line-4"],
        "只落首条 + 合并后的最新一条",
      );

      await flush(sm, session);
    } finally {
      setV3MasterSinkSingleton(null);
    }
  });

  test("每流 cap:达上限后落 capped marker,之后既不落也不转", async () => {
    const captured = makeCapturingSink();
    setV3MasterSinkSingleton(captured.sink);
    try {
      const sm = new SessionManager(makeConfigStub());
      const smAny = sm as unknown as {
        _tailFoldMinIntervalMs: number;
        _tailFoldStreamCap: number;
      };
      smAny._tailFoldMinIntervalMs = 0; // 关限频:每条不同内容都立即持久化
      smAny._tailFoldStreamCap = 3; // 缩小 cap 以精确断言
      const { session, runner, events } = await runFoldTurn(sm, "g".repeat(32));
      const baseline = captured.payloads.length;

      // 前 3 条真实落,第 4 条(达 cap)落 capped marker。
      for (let i = 1; i <= 4; i++) {
        runner.msg(mkTail({ tail: `l-${i}`, total_bytes: i }));
        await sm.awaitPendingPersistence();
      }
      // 封顶后:第 5、6 条丢弃。
      runner.msg(mkTail({ tail: "l-5", total_bytes: 5 }));
      runner.msg(mkTail({ tail: "l-6", total_bytes: 6 }));
      await sm.awaitPendingPersistence();

      const tails = captured.payloads.slice(baseline);
      assert.equal(tails.length, 4, "3 条真实 tail + 1 条 capped marker");
      assert.deepEqual(
        tails.map((p) => (p.runtimeEvents?.[0].payload as { subtype?: string }).subtype),
        [
          "bash_output_tail",
          "bash_output_tail",
          "bash_output_tail",
          "bash_output_tail_capped",
        ],
      );
      const marker = tails[3].runtimeEvents?.[0].payload as {
        suppressed_reason?: string;
        tool_use_id?: string;
      };
      assert.equal(marker.suppressed_reason, "cap");
      assert.equal(marker.tool_use_id, "tool-bg");
      assert.equal(tailBlockCount(events), 3, "只转发 3 条真实 tail(marker 与封顶后事件不转发)");

      await flush(sm, session);
    } finally {
      setV3MasterSinkSingleton(null);
    }
  });

  test("session destroy:flush pending(最终态豁免限频)", async () => {
    const captured = makeCapturingSink();
    setV3MasterSinkSingleton(captured.sink);
    try {
      const sm = new SessionManager(makeConfigStub());
      const { session, runner } = await runFoldTurn(sm, "h".repeat(32));
      const baseline = captured.payloads.length;
      // 挂进 sessions 表,让 destroySession 能定位到它。
      (sm as unknown as { sessions: Map<string, AgentSession> }).sessions.set(
        session.sessionKey,
        session,
      );

      runner.msg(mkTail({ tail: "first", total_bytes: 1 })); // 立即落
      runner.msg(mkTail({ tail: "second", total_bytes: 2 })); // 默认 5s 窗口内 → pending
      await sm.awaitPendingPersistence();
      assert.equal(captured.payloads.length - baseline, 1, "pending 未到点,仅首条落");

      await sm.destroySession(session.sessionKey); // 应 flush pending,不等 5s 定时器

      const tails = captured.payloads.slice(baseline);
      assert.equal(tails.length, 2, "destroy 触发 pending 的 terminal flush");
      assert.equal(
        (tails[1].runtimeEvents?.[0].payload as { tail?: string }).tail,
        "second",
      );
    } finally {
      setV3MasterSinkSingleton(null);
    }
  });

  test("F1 三态:queued(已可靠排队)等同成功 —— 转发 + 更新 hash(同内容后续被抑制)", async () => {
    const captured = makeCapturingSink({ ok: false, queued: true, errorClass: "transient" });
    setV3MasterSinkSingleton(captured.sink);
    try {
      const sm = new SessionManager(makeConfigStub());
      const { session, runner, events } = await runFoldTurn(sm, "q".repeat(32));
      const baseline = captured.payloads.length;

      runner.msg(mkTail()); // master 不可达 → queued(stage 已 fsync)
      await sm.awaitPendingPersistence();
      // queued 视作成功:已 stage(payload 落盘)+ 转发 + 更新 hash。
      assert.equal(captured.payloads.length - baseline, 1, "queued 帧已 stage");
      assert.equal(tailBlockCount(events), 1, "queued 帧照常转发(帧已可靠落盘)");

      // 同内容后续:hash 已更新 → 稳态早退抑制,不再重复 stage。
      runner.msg(mkTail());
      runner.msg(mkTail());
      await sm.awaitPendingPersistence();
      assert.equal(captured.payloads.length - baseline, 1, "同内容不因 queued 反复重 stage");

      await flush(sm, session);
    } finally {
      setV3MasterSinkSingleton(null);
    }
  });

  test("F1 三态:dropped(永久丢弃)不算成功 —— 不转发、hash 不更新(下次重试)", async () => {
    const captured = makeCapturingSink({ ok: false, queued: false, droppedReason: "gone-410" });
    setV3MasterSinkSingleton(captured.sink);
    try {
      const sm = new SessionManager(makeConfigStub());
      (sm as unknown as { _tailFoldMinIntervalMs: number })._tailFoldMinIntervalMs = 0; // 关限频
      const { session, runner, events } = await runFoldTurn(sm, "r".repeat(32));
      const baseline = captured.payloads.length;

      runner.msg(mkTail());
      await sm.awaitPendingPersistence();
      runner.msg(mkTail()); // 同内容:因 dropped 未更新 hash → 不被抑制,重试
      await sm.awaitPendingPersistence();

      assert.equal(captured.payloads.length - baseline, 2, "dropped 不更新 hash → 同内容会重试(2 次 stage 尝试)");
      assert.equal(tailBlockCount(events), 0, "dropped 绝不转发(维持'转发的必已持久化')");

      await flush(sm, session);
    } finally {
      setV3MasterSinkSingleton(null);
    }
  });

  test("F2 owner 多流 cap:跨流聚合达 owner 上限 → 落一条 owner marker,该 owner 全停", async () => {
    const captured = makeCapturingSink();
    setV3MasterSinkSingleton(captured.sink);
    try {
      const sm = new SessionManager(makeConfigStub());
      const smAny = sm as unknown as {
        _tailFoldMinIntervalMs: number;
        _tailFoldStreamCap: number;
        _tailFoldOwnerCap: number;
      };
      smAny._tailFoldMinIntervalMs = 0;
      smAny._tailFoldStreamCap = 100; // 高到不触发 per-stream cap
      smAny._tailFoldOwnerCap = 3; // 跨流聚合上限
      const { session, runner, events } = await runFoldTurn(sm, "o".repeat(32), {
        toolIds: ["ta", "tb", "tc", "td"],
      });
      const baseline = captured.payloads.length;

      // 4 个不同流(同一 turn = 同一 ownerTurnKey)各发 1 条:前 3 落,第 4 触发 owner cap。
      for (const id of ["ta", "tb", "tc", "td"]) {
        runner.msg(mkTail({ tool_use_id: id, tail: `x-${id}` }));
        await sm.awaitPendingPersistence();
      }
      // owner 已封顶:任意流后续事件全丢。
      runner.msg(mkTail({ tool_use_id: "ta", tail: "after-cap" }));
      await sm.awaitPendingPersistence();

      const tails = captured.payloads.slice(baseline);
      assert.equal(tails.length, 4, "3 条真实 tail + 1 条 owner marker");
      assert.deepEqual(
        tails.map((p) => (p.runtimeEvents?.[0].payload as { subtype?: string }).subtype),
        [
          "bash_output_tail",
          "bash_output_tail",
          "bash_output_tail",
          "bash_output_tail_capped",
        ],
      );
      assert.equal(
        (tails[3].runtimeEvents?.[0].payload as { suppressed_reason?: string }).suppressed_reason,
        "owner_cap",
      );
      assert.equal(tailBlockCount(events), 3, "封顶后不再转发");

      await flush(sm, session);
    } finally {
      setV3MasterSinkSingleton(null);
    }
  });

  test("F1b capped marker 冻结:dropped 时按同一 identity 重试,不生成多条不同 marker", async () => {
    const captured = makeCapturingSink({ ok: false, queued: false, droppedReason: "gone" });
    setV3MasterSinkSingleton(captured.sink);
    try {
      const sm = new SessionManager(makeConfigStub());
      const smAny = sm as unknown as { _tailFoldMinIntervalMs: number; _tailFoldStreamCap: number };
      smAny._tailFoldMinIntervalMs = 0;
      smAny._tailFoldStreamCap = 2;
      const { session, runner } = await runFoldTurn(sm, "z".repeat(32));
      const baseline = captured.payloads.length;

      // dropped sink:真实 tail 不计入 persistedCount(dropped 不更新)→ cap 永不到。
      // 换 acked 让前 2 条落定后再切 dropped 不现实;改用 streamCap=0 直接触发 marker。
      smAny._tailFoldStreamCap = 0;
      runner.msg(mkTail({ tail: "a" }));
      await sm.awaitPendingPersistence();
      runner.msg(mkTail({ tail: "b" })); // 再触发一次 marker(仍 dropped)
      await sm.awaitPendingPersistence();

      const markers = captured.payloads
        .slice(baseline)
        .filter(
          (p) =>
            (p.runtimeEvents?.[0].payload as { subtype?: string }).subtype ===
            "bash_output_tail_capped",
        );
      assert.ok(markers.length >= 2, "dropped → marker 反复重试");
      // 冻结验证:所有 marker 的 event ordinal + observedAt 完全一致(同一冻结对象)。
      const first = markers[0].runtimeEvents?.[0];
      for (const m of markers) {
        const ev = m.runtimeEvents?.[0];
        assert.equal(ev?.ordinal, first?.ordinal, "marker ordinal 冻结");
        assert.equal(ev?.observedAt, first?.observedAt, "marker observedAt 冻结");
      }

      await flush(sm, session);
    } finally {
      setV3MasterSinkSingleton(null);
    }
  });

  // 收集器里只挑 bash_output_tail(隔离 turn 本身在 turn-end 推入的 runtimeEvents)。
  const tailsInCollector = (collector: unknown[]): string[] =>
    collector
      .map((e) => (e as { payload?: { subtype?: string; tail?: string } }).payload)
      .filter((p): p is { subtype: string; tail?: string } => p?.subtype === "bash_output_tail")
      .map((p) => p.tail ?? "");

  test("F4 delegate 收集器:acked/queued 才进 + flush 排空 pending(摘取前 await 链)", async () => {
    const captured = makeCapturingSink();
    setV3MasterSinkSingleton(captured.sink);
    try {
      const sm = new SessionManager(makeConfigStub());
      const collector: DurableRuntimeEvent[] = [];
      const { session, runner } = await runFoldTurn(sm, "d".repeat(32), {
        sessionOver: { _durableDelegateRuntimeEvents: collector },
      });

      runner.msg(mkTail({ tail: "one", total_bytes: 1 })); // 立即落
      runner.msg(mkTail({ tail: "two", total_bytes: 2 })); // <5s → pending
      await sm.awaitPendingPersistence();
      assert.deepEqual(tailsInCollector(collector), ["one"], "落定的 tail 进收集器(pending 未 flush)");

      // flush 排空 pending → 收集器补齐(F4:handleDelegateTask 摘取前必须 await 该链)。
      await flush(sm, session);
      assert.deepEqual(tailsInCollector(collector), ["one", "two"], "flush 后 pending 也进收集器");
    } finally {
      setV3MasterSinkSingleton(null);
    }
  });

  test("F4 delegate 收集器失败路径:dropped tail 绝不进收集器", async () => {
    const captured = makeCapturingSink({ ok: false, queued: false, droppedReason: "gone" });
    setV3MasterSinkSingleton(captured.sink);
    try {
      const sm = new SessionManager(makeConfigStub());
      const collector: DurableRuntimeEvent[] = [];
      const { session, runner } = await runFoldTurn(sm, "p".repeat(32), {
        sessionOver: { _durableDelegateRuntimeEvents: collector },
      });

      runner.msg(mkTail({ tail: "lost" }));
      await sm.awaitPendingPersistence();
      assert.deepEqual(tailsInCollector(collector), [], "dropped 的 tail 不进 delegate 收集器");

      await flush(sm, session);
      assert.deepEqual(tailsInCollector(collector), []);
    } finally {
      setV3MasterSinkSingleton(null);
    }
  });

  test("F6 owner 预算跨 session 并发不超发:两 session 同 owner + 延迟 sink,总落定恰=cap", async () => {
    const captured = makeDelayingSink(25); // 拉宽落定窗口,暴露非串行会超发
    setV3MasterSinkSingleton(captured.sink);
    try {
      const sm = new SessionManager(makeConfigStub());
      const smAny = sm as unknown as { _tailFoldMinIntervalMs: number; _tailFoldOwnerCap: number };
      smAny._tailFoldMinIntervalMs = 0;
      smAny._tailFoldOwnerCap = 1; // 硬:owner 只准落 1 条真实 tail
      const owner = {
        channel: "delegate",
        _billingParentTurnKey: "shared-owner",
        _usageAttribution: { mode: "delegate", parentSessionId: "shared-peer" },
      } as unknown as Partial<AgentSession>;
      const a = await runFoldTurn(sm, "a".repeat(32), { toolIds: ["a-bash"], sessionOver: owner });
      const b = await runFoldTurn(sm, "b".repeat(32), { toolIds: ["b-bash"], sessionOver: owner });
      const baseline = captured.payloads.length;

      // 两 session 同一 ownerTurnKey 的 tail **并发**注入(不 await 间隔)。
      a.runner.msg(mkTail({ tool_use_id: "a-bash", parent_tool_use_id: undefined, tail: "A1" }));
      b.runner.msg(mkTail({ tool_use_id: "b-bash", parent_tool_use_id: undefined, tail: "B1" }));
      await sm.awaitPendingPersistence();

      const tails = captured.payloads.slice(baseline);
      const real = tails.filter(
        (p) => (p.runtimeEvents?.[0].payload as { subtype?: string }).subtype === "bash_output_tail",
      );
      const markers = tails.filter(
        (p) =>
          (p.runtimeEvents?.[0].payload as { subtype?: string }).subtype ===
          "bash_output_tail_capped",
      );
      assert.equal(real.length, 1, "owner cap=1:跨 session 并发也只落 1 条真实 tail(无超发)");
      assert.equal(markers.length, 1, "第二条转为 owner marker");

      await flush(sm, a.session);
      await flush(sm, b.session);
    } finally {
      setV3MasterSinkSingleton(null);
    }
  });

  test("F7 terminal flush 尊重 cap:owner capped 后 pending 不落盘(destroy 也不豁免)", async () => {
    const captured = makeCapturingSink();
    setV3MasterSinkSingleton(captured.sink);
    try {
      const sm = new SessionManager(makeConfigStub());
      (sm as unknown as { _tailFoldOwnerCap: number })._tailFoldOwnerCap = 2; // 默认 5s 限频保留
      const { session, runner } = await runFoldTurn(sm, "w".repeat(32), { toolIds: ["t1", "t2"] });
      (sm as unknown as { sessions: Map<string, AgentSession> }).sessions.set(session.sessionKey, session);
      const baseline = captured.payloads.length;

      runner.msg(mkTail({ tool_use_id: "t1", tail: "a" })); // 立即落,owner=1
      await sm.awaitPendingPersistence();
      runner.msg(mkTail({ tool_use_id: "t2", tail: "b" })); // 立即落,owner=2
      await sm.awaitPendingPersistence();
      // 各流第二条(<5s)→ pending;此刻 owner 未 capped(尚无 tail 超过 cap)。
      runner.msg(mkTail({ tool_use_id: "t1", tail: "a2" }));
      runner.msg(mkTail({ tool_use_id: "t2", tail: "c" }));

      await sm.destroySession(session.sessionKey); // terminal flush(runner 已停)

      const tails = captured.payloads.slice(baseline);
      const real = tails.filter(
        (p) => (p.runtimeEvents?.[0].payload as { subtype?: string }).subtype === "bash_output_tail",
      );
      // a2 触发 owner cap → 转 owner marker;c 落入 owner.capped → 丢弃。真实 tail 恒=cap。
      assert.equal(real.length, 2, "真实 tail 恰=owner cap(terminal flush 不豁免 cap)");
      assert.deepEqual(
        real.map((p) => (p.runtimeEvents?.[0].payload as { tail?: string }).tail).sort(),
        ["a", "b"],
        "a2/c 均未作为真实 tail 落盘",
      );
      assert.ok(
        tails.some(
          (p) =>
            (p.runtimeEvents?.[0].payload as { suppressed_reason?: string }).suppressed_reason ===
            "owner_cap",
        ),
        "落一条 owner marker",
      );
    } finally {
      setV3MasterSinkSingleton(null);
    }
  });

  test("legacy 'skipped'(未落盘非失败):tail 仍转发 + 更新 hash 去重,但不计预算", async () => {
    setV3MasterSinkSingleton(null); // 无 sink → legacy 本地路径;post-terminal tail(空 text)→ skipped
    try {
      const sm = new SessionManager(makeConfigStub());
      const smAny = sm as unknown as { _tailFoldMinIntervalMs: number; _tailFoldStreamCap: number };
      smAny._tailFoldMinIntervalMs = 0;
      smAny._tailFoldStreamCap = 2; // 若 skipped 误计预算,3 条不同内容会触发 cap marker
      const { session, runner, events } = await runFoldTurn(sm, "s".repeat(32));

      // 4 条不同内容 → 全 skipped:全部转发,且因 hash 更新使重复被去重。
      for (const n of [1, 2, 3, 4]) {
        runner.msg(mkTail({ tail: `k-${n}`, total_bytes: n }));
        await sm.awaitPendingPersistence();
      }
      runner.msg(mkTail({ tail: "k-4", total_bytes: 4 })); // 与上条同内容 → 去重丢弃
      await sm.awaitPendingPersistence();

      assert.equal(tailBlockCount(events), 4, "skipped 仍转发(4 条不同内容各转发一次)");
      // 若 skipped 计预算,streamCap=2 会在第 3 条落 cap marker → 但 legacy 无 sink 不落盘,
      // 关键断言是"未触发 cap 提前静默":第 4 条仍被转发(未因 cap 停流)。
      const lastTail = events
        .filter(
          (e): e is Extract<SessionStreamEvent, { kind: "block" }> =>
            e.kind === "block" && (e.block as { kind: string }).kind === "tool_output_tail",
        )
        .pop();
      assert.equal((lastTail!.block as { tail?: string }).tail, "k-4", "第 4 条(cap 之外)仍转发 → skipped 不计预算");

      const beforeBatch = tailBlockCount(events);
      for (const n of [5, 6, 7, 8]) {
        runner.msg(mkTail({ tail: `k-${n}`, total_bytes: n }));
      }
      await sm.awaitPendingPersistence();
      assert.equal(
        tailBlockCount(events) - beforeBatch,
        4,
        "同批 skipped tail 也不应按计划数提前触发 cap",
      );

      await flush(sm, session);
    } finally {
      setV3MasterSinkSingleton(null);
    }
  });

  // ── B5/B6 post-terminal 归属 fail-closure + 非 tail dropped 门控 ───────────────
  type DispatchCtx = {
    ownerTurnKey: string | undefined | null;
    ownerSessionId: string | undefined | null;
    turnIndex: number;
    onEvent: (e: SessionStreamEvent) => void;
  };
  const dispatch = (
    sm: SessionManager,
    session: AgentSession,
    event: DurableRuntimeEvent,
    block: unknown,
    ctx: DispatchCtx,
  ): void =>
    (sm as unknown as {
      _dispatchPostTerminalRuntimeEvent: (
        s: AgentSession,
        e: DurableRuntimeEvent,
        b: unknown,
        c: DispatchCtx,
      ) => void;
    })._dispatchPostTerminalRuntimeEvent(session, event, block, ctx);
  const missingOwnerMetrics = (sm: SessionManager): { tailDropped: number; nonTailForwarded: number } =>
    (sm as unknown as { _missingOwnerMetrics: { tailDropped: number; nonTailForwarded: number } })
      ._missingOwnerMetrics;
  const nonTailEvent = (): DurableRuntimeEvent =>
    ({
      ordinal: 1,
      observedAt: Date.now(),
      source: "gateway",
      payload: { type: "system", subtype: "runtime_note" },
    }) as unknown as DurableRuntimeEvent;
  const tailEvent = (): DurableRuntimeEvent =>
    ({
      ordinal: 1,
      observedAt: Date.now(),
      source: "ccb",
      payload: mkTail(),
    }) as unknown as DurableRuntimeEvent;
  const anyBlock = { kind: "tool_output_tail", tail: "x" } as unknown;

  test("B5 delegate 缺 parentTurnKey:post-terminal tail fail-closed 丢弃(不裸转发)+ 计数", async () => {
    const captured = makeCapturingSink();
    setV3MasterSinkSingleton(captured.sink);
    try {
      const sm = new SessionManager(makeConfigStub());
      // delegate 会话只有 parentSessionId、**缺 _billingParentTurnKey** → ownerTurnKey 归属缺失。
      const { session, runner, events } = await runFoldTurn(sm, "m".repeat(32), {
        sessionOver: {
          channel: "delegate",
          _usageAttribution: { mode: "delegate", parentSessionId: "parent-peer" },
        } as unknown as Partial<AgentSession>,
      });
      const baseline = captured.payloads.length;

      runner.msg(mkTail()); // 归属不明的 tail
      await sm.awaitPendingPersistence();

      assert.equal(tailBlockCount(events), 0, "归属不明的 tail 绝不裸转发(fail-closed)");
      assert.equal(captured.payloads.length, baseline, "未持久化任何 continuation");
      assert.ok(missingOwnerMetrics(sm).tailDropped >= 1, "tailDropped 计数活体");

      await flush(sm, session);
    } finally {
      setV3MasterSinkSingleton(null);
    }
  });

  test("B5 归属缺失 + 非 tail:保持兜底转发(丢弃即真丢内容)+ 计数", () => {
    const sm = new SessionManager(makeConfigStub());
    const runner = new FakeCcbRunner(() => {});
    const session = makeSession(runner, { channel: "webchat" });
    const events: SessionStreamEvent[] = [];
    dispatch(sm, session, nonTailEvent(), anyBlock, {
      ownerTurnKey: undefined, // 归属缺失
      ownerSessionId: "peer",
      turnIndex: 1,
      onEvent: (e) => events.push(e),
    });
    assert.equal(events.length, 1, "非 tail 归属缺失仍兜底转发");
    assert.equal(missingOwnerMetrics(sm).nonTailForwarded, 1, "nonTailForwarded 计数活体");
    assert.equal(missingOwnerMetrics(sm).tailDropped, 0, "非 tail 不计 tailDropped");
  });

  test("B6 非 tail persist=dropped:fail-closed 不转发 + 不进 durable 收集器", async () => {
    const captured = makeCapturingSink({ ok: false, queued: false, droppedReason: "gone" });
    setV3MasterSinkSingleton(captured.sink);
    try {
      const sm = new SessionManager(makeConfigStub());
      const collector: DurableRuntimeEvent[] = [];
      const runner = new FakeCcbRunner(() => {});
      const session = makeSession(runner, {
        channel: "webchat",
        _durableDelegateRuntimeEvents: collector,
      } as unknown as Partial<AgentSession>);
      const events: SessionStreamEvent[] = [];
      const baseline = captured.payloads.length;

      dispatch(sm, session, nonTailEvent(), anyBlock, {
        ownerTurnKey: "owner-1",
        ownerSessionId: "peer",
        turnIndex: 1,
        onEvent: (e) => events.push(e),
      });
      await sm.awaitPendingPersistence();

      assert.equal(events.length, 0, "dropped 的非 tail 事件绝不抢先展示(fail-closed)");
      assert.equal(collector.length, 0, "dropped 不进 durable 收集器");
      assert.equal(captured.payloads.length - baseline, 1, "持久化确有尝试(结果 dropped)");
    } finally {
      setV3MasterSinkSingleton(null);
    }
  });

  test("B6 非 tail persist=acked:先落盘后转发 + 进 durable 收集器", async () => {
    const captured = makeCapturingSink(); // ok:true → acked
    setV3MasterSinkSingleton(captured.sink);
    try {
      const sm = new SessionManager(makeConfigStub());
      const collector: DurableRuntimeEvent[] = [];
      const runner = new FakeCcbRunner(() => {});
      const session = makeSession(runner, {
        channel: "webchat",
        _durableDelegateRuntimeEvents: collector,
      } as unknown as Partial<AgentSession>);
      const events: SessionStreamEvent[] = [];
      const baseline = captured.payloads.length;

      dispatch(sm, session, nonTailEvent(), anyBlock, {
        ownerTurnKey: "owner-1",
        ownerSessionId: "peer",
        turnIndex: 1,
        onEvent: (e) => events.push(e),
      });
      await sm.awaitPendingPersistence();

      assert.equal(events.length, 1, "acked 后转发");
      assert.equal(collector.length, 1, "acked 进 durable 收集器");
      assert.equal(captured.payloads.length - baseline, 1, "落盘一条");
    } finally {
      setV3MasterSinkSingleton(null);
    }
  });

  test("B5 归属缺失 + tail(直调接缝):fail-closed 丢弃,不转发不持久化", async () => {
    const captured = makeCapturingSink();
    setV3MasterSinkSingleton(captured.sink);
    try {
      const sm = new SessionManager(makeConfigStub());
      const runner = new FakeCcbRunner(() => {});
      const session = makeSession(runner, { channel: "webchat" });
      const events: SessionStreamEvent[] = [];
      const baseline = captured.payloads.length;

      dispatch(sm, session, tailEvent(), anyBlock, {
        ownerTurnKey: "owner-1",
        ownerSessionId: undefined, // 归属缺失(缺 sessionId)
        turnIndex: 1,
        onEvent: (e) => events.push(e),
      });
      await sm.awaitPendingPersistence();

      assert.equal(events.length, 0, "归属不明的 tail 直调也 fail-closed 丢弃");
      assert.equal(captured.payloads.length, baseline, "未持久化");
      assert.ok(missingOwnerMetrics(sm).tailDropped >= 1, "tailDropped 计数活体");
    } finally {
      setV3MasterSinkSingleton(null);
    }
  });
});

describe("active-turn replay lock-owner lifecycle", () => {
  test("a queued submit cannot replace the marker until it actually owns session.lock", async () => {
    const sm = new SessionManager(makeConfigStub());
    let submitCount = 0;
    let finishFirst!: () => void;
    let firstEngineReady!: () => void;
    const firstEngineStarted = new Promise<void>((resolve) => { firstEngineReady = resolve; });
    const runner = new FakeCcbRunner((r) => {
      submitCount++;
      if (submitCount === 1) {
        finishFirst = () => {
          r.text("first complete");
          r.result({ stop_reason: "end_turn", usage: { output_tokens: 1 } });
        };
        firstEngineReady();
        return;
      }
      setImmediate(() => {
        r.text("second complete");
        r.result({ stop_reason: "end_turn", usage: { output_tokens: 1 } });
      });
    });
    const session = makeSession(runner);
    const lifecycle: string[] = [];
    const hooks = (id: string) => ({
      onStart: () => lifecycle.push(`start:${id}`),
      onBeforeRelease: (error: unknown | undefined) => {
        assert.equal(error, undefined);
        lifecycle.push(`before:${id}`);
      },
      onEnd: () => lifecycle.push(`end:${id}`),
    });

    const first = submitWithReplayLifecycle(sm, session, "first", "m-user-1", hooks("u1"));
    await firstEngineStarted;
    const second = submitWithReplayLifecycle(sm, session, "second", "m-user-2", hooks("u2"));
    await new Promise((resolve) => setTimeout(resolve, 20));
    assert.deepEqual(lifecycle, ["start:u1"]);
    assert.equal(session._runningClientMessageId, "m-user-1");

    finishFirst();
    await first;
    await second;
    assert.deepEqual(lifecycle, [
      "start:u1", "before:u1", "end:u1",
      "start:u2", "before:u2", "end:u2",
    ]);
    assert.equal(session._runningClientMessageId, undefined);
    assert.equal(session._activeTurnCount, 0);
  });

  test("hook failures never mask the turn or strand the session lock", async () => {
    const sm = new SessionManager(makeConfigStub());
    let submitCount = 0;
    const runner = new FakeCcbRunner((r) => {
      submitCount++;
      setImmediate(() => {
        r.text(`answer-${submitCount}`);
        r.result({ stop_reason: "end_turn", usage: { output_tokens: 1 } });
      });
    });
    const session = makeSession(runner);
    await submitWithReplayLifecycle(sm, session, "first", "m-user-1", {
      onStart: () => { throw new Error("start hook"); },
      onBeforeRelease: () => { throw new Error("before hook"); },
      onEnd: () => { throw new Error("end hook"); },
    });
    await sm.submit(session, "second", () => {});
    assert.equal(submitCount, 2, "a second turn acquired the released lock");
    assert.equal(session._runningClientMessageId, undefined);
    assert.equal(session._activeTurnCount, 0);
  });

  test("the exact browser user-row id reaches the immutable terminal tape", async () => {
    const captured = makeCapturingSink();
    setV3MasterSinkSingleton(captured.sink);
    try {
      const sm = new SessionManager(makeConfigStub());
      const runner = new FakeCcbRunner((r) => {
        setImmediate(() => {
          r.text("durable exact answer");
          r.result({ stop_reason: "end_turn", usage: { output_tokens: 2 } });
        });
      });
      const session = makeSession(runner, { channel: "webchat", userId: "user-1" });
      await submitWithReplayLifecycle(sm, session, "question", "m-user-exact", {
        onStart: () => {},
        onBeforeRelease: () => {},
        onEnd: () => {},
      });
      assert.equal(captured.payloads.length, 1);
      assert.equal(captured.payloads[0]!.clientMessageId, "m-user-exact");
    } finally {
      setV3MasterSinkSingleton(null);
    }
  });
});

// ── 引擎冷启动可见状态(engine_starting / engine_resuming,INC-20260824)──────

describe("engine cold-start turn_status", () => {
  function statusesOf(events: SessionStreamEvent[]): unknown[] {
    return events
      .filter((e): e is Extract<SessionStreamEvent, { kind: "turn_status" }> => e.kind === "turn_status")
      .map((e) => e.status);
  }

  test("冷 runner:submit 前发 engine_starting,spawn(resumed)升级 engine_resuming,首块前清 null", async () => {
    const sm = new SessionManager(makeConfigStub());
    const events: SessionStreamEvent[] = [];
    const runner = new FakeCcbRunner((r) => {
      setImmediate(() => {
        r.emit("spawn", { resumed: true });
        r.text("first delta");
        r.result();
      });
    });
    runner.isRunning = false;
    const session = makeSession(runner);
    await runOneTurn(sm, session, events);
    assert.deepEqual(statusesOf(events), ["engine_starting", "engine_resuming", null]);
    const nullIdx = events.findIndex((e) => e.kind === "turn_status" && e.status === null);
    const blockIdx = events.findIndex((e) => e.kind === "block");
    assert.ok(nullIdx >= 0 && blockIdx > nullIdx, "null 清态帧必须先于首个内容块发出");
  });

  test("热 runner:整轮不发任何 engine_* 帧", async () => {
    const sm = new SessionManager(makeConfigStub());
    const events: SessionStreamEvent[] = [];
    const runner = new FakeCcbRunner((r) => {
      setImmediate(() => {
        r.text("warm answer");
        r.result();
      });
    });
    const session = makeSession(runner);
    await runOneTurn(sm, session, events);
    assert.deepEqual(statusesOf(events), []);
  });

  test("轮间 isRunning=false 但 hasWarmProcess=true（远端热通道/持久化子进程）:续聊不误发 engine_starting", async () => {
    const sm = new SessionManager(makeConfigStub());
    const events: SessionStreamEvent[] = [];
    const runner = new FakeCcbRunner((r) => {
      setImmediate(() => {
        r.emit("model_progress", "call_start");
        r.text("warm remote follow-up");
        r.result();
      });
    });
    runner.isRunning = false;
    const session = makeSession(runner);
    (session.runner as unknown as { hasWarmProcess?: boolean }).hasWarmProcess = true;
    await runOneTurn(sm, session, events);
    assert.deepEqual(statusesOf(events), []);
  });

  test("后继 string 阶段态(compacting)自然覆盖启动态,不额外补 null", async () => {
    const sm = new SessionManager(makeConfigStub());
    const events: SessionStreamEvent[] = [];
    const runner = new FakeCcbRunner((r) => {
      setImmediate(() => {
        r.msg({ type: "system", subtype: "status", status: "compacting" });
        r.text("after compact");
        r.result();
      });
    });
    runner.isRunning = false;
    const session = makeSession(runner);
    await runOneTurn(sm, session, events);
    // engine_starting → compacting(覆盖)→ 首块不再有启动态可清。
    assert.deepEqual(statusesOf(events), ["engine_starting", "compacting"]);
  });

  test("后继 object 阶段态(retrying)到达前先补 null 清启动态", async () => {
    const sm = new SessionManager(makeConfigStub());
    const events: SessionStreamEvent[] = [];
    const runner = new FakeCcbRunner((r) => {
      setImmediate(() => {
        r.msg({ type: "system", subtype: "api_retry", attempt: 1, max_retries: 10, retry_delay_ms: 1000 });
        r.text("after retry");
        r.result();
      });
    });
    runner.isRunning = false;
    const session = makeSession(runner);
    await runOneTurn(sm, session, events);
    const statuses = statusesOf(events);
    assert.equal(statuses[0], "engine_starting");
    assert.equal(statuses[1], null);
    assert.equal((statuses[2] as { status?: string } | null)?.status, "retrying");
  });
});

// ── 模型已开始应答:空思考也要结束「启动引擎」并显示「深度思考中」──────────────
// 商业截图:Box Opus 5.5 最高档思考 ~150s 且思考正文为空,启动态一直挂到正文出来。

describe("model progress ends engine startup (empty thinking)", () => {
  function statusesOf(events: SessionStreamEvent[]): unknown[] {
    return events
      .filter((e): e is Extract<SessionStreamEvent, { kind: "turn_status" }> => e.kind === "turn_status")
      .map((e) => e.status);
  }
  const THINKING = { status: "working", detail: MODEL_THINKING_WORKING_DETAIL };
  function streamEvent(event: Record<string, unknown>, parent?: string): Record<string, unknown> {
    return {
      type: "stream_event",
      event,
      ...(parent ? { parent_tool_use_id: parent } : {}),
    };
  }
  function messageStart(r: FakeCcbRunner, parent?: string): void {
    r.msg(streamEvent({
      type: "message_start",
      message: { id: "msg_1", role: "assistant", content: [], usage: { input_tokens: 2, output_tokens: 1 } },
    }, parent));
  }
  function emptyThinkingStart(r: FakeCcbRunner, index = 0, parent?: string): void {
    r.msg(streamEvent({
      type: "content_block_start",
      index,
      content_block: { type: "thinking", thinking: "", signature: "" },
    }, parent));
  }
  function blockStop(r: FakeCcbRunner, index = 0, parent?: string): void {
    r.msg(streamEvent({ type: "content_block_stop", index }, parent));
  }

  test("冷 runner:message_start 前保持 engine_starting;空思考开始即清启动态并发 thinking,思考结束发 null", async () => {
    const sm = new SessionManager(makeConfigStub());
    const events: SessionStreamEvent[] = [];
    let beforeModelStart: unknown[] = [];
    let duringThinking: unknown[] = [];
    const runner = new FakeCcbRunner((r) => {
      setImmediate(() => {
        r.emit("spawn", { resumed: false });
        beforeModelStart = statusesOf(events);
        messageStart(r);
        emptyThinkingStart(r, 0);
        duringThinking = statusesOf(events);
        blockStop(r, 0);
        r.text("answer after long thinking");
        r.result();
      });
    });
    runner.isRunning = false;
    const session = makeSession(runner);
    await runOneTurn(sm, session, events);

    assert.deepEqual(beforeModelStart, ["engine_starting", "engine_starting"]);
    assert.deepEqual(duringThinking, ["engine_starting", "engine_starting", null, THINKING]);
    assert.equal(
      events.filter((e) => e.kind === "block").length > 0 &&
        events.findIndex((e) => e.kind === "block") >
          events.findIndex((e) => e.kind === "turn_status" && e.status === null),
      true,
      "启动态必须在任何可见内容块之前被清",
    );
    assert.deepEqual(statusesOf(events), ["engine_starting", "engine_starting", null, THINKING, null]);
  });

  test("message_start 本身(无思考块)即清启动态", async () => {
    const sm = new SessionManager(makeConfigStub());
    const events: SessionStreamEvent[] = [];
    let afterStart: unknown[] = [];
    const runner = new FakeCcbRunner((r) => {
      setImmediate(() => {
        messageStart(r);
        afterStart = statusesOf(events);
        r.text("plain answer");
        r.result();
      });
    });
    runner.isRunning = false;
    const session = makeSession(runner);
    await runOneTurn(sm, session, events);
    assert.deepEqual(afterStart, ["engine_starting", null]);
    assert.deepEqual(statusesOf(events), ["engine_starting", null]);
  });

  test("思考期间按 keepalive 周期重发 thinking(计时持续推进),思考结束后停", async (t) => {
    t.mock.timers.enable({ apis: ["setInterval"] });
    try {
      const sm = new SessionManager(makeConfigStub());
      const events: SessionStreamEvent[] = [];
      let ticksDuring = 0;
      const runner = new FakeCcbRunner((r) => {
        setImmediate(() => {
          messageStart(r);
          emptyThinkingStart(r, 0);
          t.mock.timers.tick(MODEL_THINKING_KEEPALIVE_MS);
          t.mock.timers.tick(MODEL_THINKING_KEEPALIVE_MS);
          ticksDuring = statusesOf(events).filter((s) => JSON.stringify(s) === JSON.stringify(THINKING)).length;
          blockStop(r, 0);
          t.mock.timers.tick(MODEL_THINKING_KEEPALIVE_MS * 3);
          r.text("done");
          r.result();
        });
      });
      const session = makeSession(runner);
      await runOneTurn(sm, session, events);
      assert.equal(ticksDuring, 3, "开始一次 + 两个 keepalive 周期");
      const statuses = statusesOf(events);
      assert.equal(statuses.filter((s) => JSON.stringify(s) === JSON.stringify(THINKING)).length, 3);
      assert.equal(statuses[statuses.length - 1], null);
    } finally {
      t.mock.timers.reset();
    }
  });

  test("思考块未关就收尾(final):停止 keepalive,不再发 thinking", async (t) => {
    t.mock.timers.enable({ apis: ["setInterval"] });
    try {
      const sm = new SessionManager(makeConfigStub());
      const events: SessionStreamEvent[] = [];
      const runner = new FakeCcbRunner((r) => {
        setImmediate(() => {
          messageStart(r);
          emptyThinkingStart(r, 0);
          r.result();
        });
      });
      const session = makeSession(runner);
      // 无可见输出的收尾会被判 PHANTOM_TURN 拒绝 —— 这同样是终态,keepalive 必须停。
      await runOneTurn(sm, session, events).catch(() => {});
      const before = statusesOf(events).length;
      t.mock.timers.tick(MODEL_THINKING_KEEPALIVE_MS * 5);
      assert.equal(statusesOf(events).length, before);
    } finally {
      t.mock.timers.reset();
    }
  });

  test("思考中途后继阶段态(compacting)接管:停 keepalive,thinking_stop 不再发 null 覆盖它", async (t) => {
    t.mock.timers.enable({ apis: ["setInterval"] });
    try {
      const sm = new SessionManager(makeConfigStub());
      const events: SessionStreamEvent[] = [];
      let afterStop: unknown[] = [];
      const runner = new FakeCcbRunner((r) => {
        setImmediate(() => {
          messageStart(r);
          emptyThinkingStart(r, 0);
          r.msg({ type: "system", subtype: "status", status: "compacting" });
          t.mock.timers.tick(MODEL_THINKING_KEEPALIVE_MS * 3);
          blockStop(r, 0);
          afterStop = statusesOf(events);
          r.text("after compact");
          r.result();
        });
      });
      const session = makeSession(runner);
      await runOneTurn(sm, session, events);
      assert.deepEqual(afterStop, [THINKING, "compacting"]);
    } finally {
      t.mock.timers.reset();
    }
  });

  test("子 agent 的 message_start/思考块不影响主 turn 阶段态", async () => {
    const sm = new SessionManager(makeConfigStub());
    const events: SessionStreamEvent[] = [];
    let afterSubagent: unknown[] = [];
    const runner = new FakeCcbRunner((r) => {
      setImmediate(() => {
        messageStart(r, "toolu_parent");
        emptyThinkingStart(r, 0, "toolu_parent");
        blockStop(r, 0, "toolu_parent");
        afterSubagent = statusesOf(events);
        r.text("main answer");
        r.result();
      });
    });
    runner.isRunning = false;
    const session = makeSession(runner);
    await runOneTurn(sm, session, events);
    assert.deepEqual(afterSubagent, ["engine_starting"]);
  });
});

// ── 会话打开引擎预热(preheatRunner,INC-20260824)──────────────────────────

describe("preheatRunner", () => {
  test("冷 CCB session → start() 恰好一次并 report started;并发调用单飞", async () => {
    const sm = new SessionManager(makeConfigStub());
    const runner = new FakeCcbRunner(() => {});
    runner.isRunning = false;
    runner.startDelayMs = 20;
    const session = makeSession(runner);
    (sm as unknown as { sessions: Map<string, ReturnType<typeof makeSession>> }).sessions.set(session.sessionKey, session);
    const [a, b] = await Promise.all([sm.preheatRunner(session), sm.preheatRunner(session)]);
    assert.equal(a, "started");
    // 第二个并发调用要么共享同一 in-flight(started),要么在 isRunning 后到达。
    assert.ok(b === "started" || b === "already_running");
    assert.equal(runner.startCalls, 1);
    assert.ok(session.lastUsedAt > 0, "预热成功必须刷新 lastUsedAt(重置 LRU 计时)");
  });

  test("已运行 → already_running,不再 start", async () => {
    const sm = new SessionManager(makeConfigStub());
    const runner = new FakeCcbRunner(() => {});
    const session = makeSession(runner);
    (sm as unknown as { sessions: Map<string, ReturnType<typeof makeSession>> }).sessions.set(session.sessionKey, session);
    assert.equal(await sm.preheatRunner(session), "already_running");
    assert.equal(runner.startCalls, 0);
  });

  test("planned teardown / 活跃 turn / prompt-queue in-flight → skip 且不 start", async () => {
    const sm = new SessionManager(makeConfigStub());
    const runner = new FakeCcbRunner(() => {});
    runner.isRunning = false;
    const tearing = makeSession(runner, { _plannedTeardown: "service_restart" } as never);
    assert.equal(await sm.preheatRunner(tearing), "skipped_teardown");
    const busy = makeSession(runner, { _activeTurnCount: 1 } as never);
    assert.equal(await sm.preheatRunner(busy), "skipped_busy");
    const queued = makeSession(runner);
    (sm as unknown as { _promptQueueExecutionKeys: Set<string> })._promptQueueExecutionKeys.add(
      queued.sessionKey,
    );
    assert.equal(await sm.preheatRunner(queued), "skipped_busy");
    assert.equal(runner.startCalls, 0);
  });

  test("无 preheat 能力的引擎(one-shot CLI)→ skipped_engine", async () => {
    const sm = new SessionManager(makeConfigStub());
    const session = {
      sessionKey: "agent:main:webchat:dm:oneshot",
      lock: Promise.resolve(),
      runner: { engineId: "grok", isRunning: false },
    } as never;
    assert.equal(await sm.preheatRunner(session), "skipped_engine");
  });

  test("start 抛错 → failed,不外抛;session.lock 正常释放", async () => {
    const sm = new SessionManager(makeConfigStub());
    const runner = new FakeCcbRunner(() => {});
    runner.isRunning = false;
    runner.start = async () => {
      throw new Error("spawn boom");
    };
    const session = makeSession(runner);
    (sm as unknown as { sessions: Map<string, ReturnType<typeof makeSession>> }).sessions.set(session.sessionKey, session);
    assert.equal(await sm.preheatRunner(session), "failed");
    // lock 已释放:后续等待者不悬挂。
    await session.lock;
  });

  test("永不 settle 的 preheat → deadline 后 session.lock 可被 turn 拿到且 dispatch 走全新 spawn", async () => {
    const prev = process.env.OC_ENGINE_PREHEAT_DEADLINE_MS;
    process.env.OC_ENGINE_PREHEAT_DEADLINE_MS = "40";
    try {
      const sm = new SessionManager(makeConfigStub());
      const inner = new FakeCcbRunner(() => {});
      inner.isRunning = false;
      const session = makeSession(inner);
      (sm as unknown as { sessions: Map<string, ReturnType<typeof makeSession>> }).sessions.set(session.sessionKey, session);
      const hung = new Promise<void>(() => {});
      let generation = 0;
      let startCalls = 0;
      let shutdownCalls = 0;
      session.runner.start = async () => {
        startCalls += 1;
        if (generation === 0) return hung;
        inner.isRunning = true;
      };
      session.runner.preheat = () => session.runner.start();
      session.runner.shutdown = async () => {
        shutdownCalls += 1;
        generation += 1;
        inner.isRunning = false;
      };
      const preheatP = sm.preheatRunner(session);
      await new Promise((r) => setTimeout(r, 80));
      const lockState = await Promise.race([
        session.lock.then(() => "unlocked" as const),
        new Promise<"still-locked">((r) => setTimeout(() => r("still-locked"), 100)),
      ]);
      assert.equal(lockState, "unlocked");
      assert.equal(await preheatP, "failed");
      assert.ok(shutdownCalls >= 1, "timeout must shutdown runner to drop shared spawn");
      const before = startCalls;
      await session.runner.start();
      assert.equal(startCalls, before + 1, "dispatch must cold-start, not reuse hung spawn promise");
      assert.equal(inner.isRunning, true);
    } finally {
      if (prev === undefined) Reflect.deleteProperty(process.env, "OC_ENGINE_PREHEAT_DEADLINE_MS");
      else process.env.OC_ENGINE_PREHEAT_DEADLINE_MS = prev;
    }
  });

  test("deadline 内完成的 preheat 行为不变", async () => {
    const prev = process.env.OC_ENGINE_PREHEAT_DEADLINE_MS;
    process.env.OC_ENGINE_PREHEAT_DEADLINE_MS = "200";
    try {
      const sm = new SessionManager(makeConfigStub());
      const runner = new FakeCcbRunner(() => {});
      runner.isRunning = false;
      runner.startDelayMs = 20;
      const session = makeSession(runner);
      (sm as unknown as { sessions: Map<string, ReturnType<typeof makeSession>> }).sessions.set(session.sessionKey, session);
      assert.equal(await sm.preheatRunner(session), "started");
      assert.equal(runner.startCalls, 1);
      assert.ok(session.lastUsedAt > 0);
      await session.lock;
    } finally {
      if (prev === undefined) Reflect.deleteProperty(process.env, "OC_ENGINE_PREHEAT_DEADLINE_MS");
      else process.env.OC_ENGINE_PREHEAT_DEADLINE_MS = prev;
    }
  });
});


for (const succeedsAfter of [4, Number.POSITIVE_INFINITY]) {
  test(`429 uses shared retry budget beyond three failures: ${succeedsAfter}`, async () => {
    const captured = makeCapturingSink();
    setV3MasterSinkSingleton(captured.sink);
    try {
      const sm = new SessionManager(makeConfigStub());
      const delay = (sm as unknown as { _transientRetryDelayMs: (n: number) => number });
      assert.deepEqual([0, 1, 4].map(n => delay._transientRetryDelayMs(n)), [30_000, 30_000, 30_000]);
      delay._transientRetryDelayMs = () => 0;
      let submits = 0;
      const runner = new FakeCcbRunner(r => {
        submits++;
        setImmediate(() => {
          if (submits <= succeedsAfter) r.result({ is_error: true, api_error_status: 429,
            result: `API Error: 429 ${encodeUpstreamRetryHint(Date.now())}` });
          else { r.text('ok'); r.result(); }
        });
      });
      const session = makeSession(runner, { channel: 'webchat', userId: 'user-1' });
      const events: SessionStreamEvent[] = [];
      await sm.submit(session, 'finish', e => events.push(e));
      const retries = events.filter(e => e.kind === 'turn_status' && typeof e.status === 'object' && e.status?.status === 'retrying');
      assert.equal(submits, succeedsAfter === Number.POSITIVE_INFINITY ? 6 : 5);
      assert.equal(retries.length, submits - 1);
      assert.deepEqual(runner.submittedInputs, ['finish', ...Array(submits - 1).fill(TRANSIENT_RETRY_INPUT)]);
      assert.equal(captured.payloads.length, 1);
      assert.equal(captured.payloads[0]!.status, succeedsAfter === Number.POSITIVE_INFINITY ? 'crashed' : 'completed');
      if (succeedsAfter === Number.POSITIVE_INFINITY) assert.equal(captured.payloads[0]!.errorCode, 'rate_limited');
    } finally { setV3MasterSinkSingleton(null); }
  });
}
test('429 cannot retry before upstream deadline, even when exponential delay is shorter', async () => {
  const sm = new SessionManager(makeConfigStub());
  (sm as unknown as { _transientRetryDelayMs: () => number })._transientRetryDelayMs = () => 5;
  const submittedAt: number[] = [];
  let deadline = 0;
  const runner = new FakeCcbRunner(r => {
    submittedAt.push(Date.now());
    setImmediate(() => {
      if (submittedAt.length === 1) {
        deadline = Date.now() + 80;
        r.result({ is_error: true, api_error_status: 429,
          result: `API Error: 429 ${encodeUpstreamRetryHint(deadline)}` });
      } else { r.text('ok'); r.result(); }
    });
  });
  await sm.submit(makeSession(runner), 'finish', () => {});
  assert.equal(submittedAt.length, 2);
  assert.ok(submittedAt[1]! >= deadline);
});
test('very long Retry-After does not overflow the timer and is promptly cancellable', async () => {
  const ac = new AbortController();
  let resolved = false;
  const waiting = waitForRetryDelay(2 ** 31 + 100, ac.signal).then(() => { resolved = true; });
  const rejected = assert.rejects(waiting, /abort/i);
  await new Promise(resolve => setTimeout(resolve, 30));
  assert.equal(resolved, false);
  ac.abort();
  await rejected;
});


test('429 hint is absent from projected assistant/history after successful retry, with baseline byte parity', async () => {
  const run = async (withHint: boolean) => {
    const captured = makeCapturingSink();
    setV3MasterSinkSingleton(captured.sink);
    try {
      const sm = new SessionManager(makeConfigStub());
      (sm as unknown as { _transientRetryDelayMs: () => number })._transientRetryDelayMs = () => 0;
      let submits = 0;
      const suffix = withHint ? ` ${encodeUpstreamRetryHint(0)}` : '';
      const diagnostic = `API Error: 429 ${JSON.stringify({ error: { code: 'UPSTREAM_RATE_LIMITED', message: `upstream rate limited${suffix}` } })}`;
      const runner = new FakeCcbRunner(r => {
        submits++;
        setImmediate(() => {
          if (submits === 1) {
            r.msg({ type: 'assistant', error: 'rate_limit', message: { content: [{ type: 'text', text: diagnostic }] } });
            r.result({ is_error: true, api_error_status: 429, result: diagnostic });
          } else { r.text('ok'); r.result(); }
        });
      });
      const live: SessionStreamEvent[] = [];
      await sm.submit(makeSession(runner, { channel: 'webchat', userId: 'user-1' }), 'finish', e => live.push(e));
      assert.equal(submits, 2);
      assert.equal(captured.payloads.length, 1);
      const completed = captured.payloads[0]!;
      const segments = completed.assistantSegments!.map(segment => segment.text);
      const history = segments.map(text => ({ role: 'assistant' as const, text, status: 'completed' as const }));
      const rebuilt = buildHistoricalContextPrompt(history, 'next question');
      const liveText = live.filter(e => e.kind === 'block' && e.block.kind === 'text').map(e => e.kind === 'block' && e.block.kind === 'text' ? e.block.text : '');
      assert.doesNotMatch(JSON.stringify({ text: completed.text, segments, rebuilt, liveText }), /OC_RETRY_HINT_V1/);
      return { text: completed.text, segments, rebuilt, liveText };
    } finally { setV3MasterSinkSingleton(null); }
  };
  assert.deepEqual(await run(true), await run(false));
});
