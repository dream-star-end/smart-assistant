/**
 * turn_traces 登记单元测试:fire-and-forget 语义(成功落行/无 pool 空转/失败只 warn
 * 不抛)。观测面绝不拖垮对话主链路是硬约束。
 *
 * Run: npx tsx --test packages/commercial/src/ws/__tests__/turnTraces.test.ts
 */
import assert from "node:assert/strict";
import { afterEach, describe, it, type TestContext } from "node:test";
import type { Pool } from "pg";
import {
  normalizeRuntimeRelease,
  recordTurnTrace,
  resolveRuntimeRelease,
  TURN_TRACE_DISPATCH_BACKFILL_DELAYS_MS,
  updateTurnTraceDispatch,
} from "../turnTraces.js";

const SAVED_OC_RUNTIME_RELEASE = process.env.OC_RUNTIME_RELEASE;
afterEach(() => {
  if (SAVED_OC_RUNTIME_RELEASE === undefined) delete process.env.OC_RUNTIME_RELEASE;
  else process.env.OC_RUNTIME_RELEASE = SAVED_OC_RUNTIME_RELEASE;
});

async function drainBackoff(t: TestContext) {
  // Each write schedules the next retry only after its promise rejects or
  // reports no rows. Flush those callbacks before advancing to the next delay.
  for (const ms of TURN_TRACE_DISPATCH_BACKFILL_DELAYS_MS) {
    if (ms) t.mock.timers.tick(ms);
    await new Promise((resolve) => setImmediate(resolve));
  }
}

const ROW = {
  traceId: "5abe495ea308943a99e853649297b1b5",
  userId: 1n,
  sessionKey: "agent:main:webchat:dm:webmrels3idbzdqjl",
  agentId: "main",
  model: "gpt-5.6-sol",
};

describe("recordTurnTrace", () => {
  it("有 pool → 以 ON CONFLICT DO NOTHING 形式插入全部字段", async () => {
    delete process.env.OC_RUNTIME_RELEASE;
    const calls: Array<{ sql: string; params: unknown[] }> = [];
    const pool = {
      query: (sql: string, params: unknown[]) => {
        calls.push({ sql, params });
        return Promise.resolve({ rows: [] });
      },
    } as unknown as Pool;
    recordTurnTrace(pool, undefined, ROW);
    await new Promise((r) => setImmediate(r));
    assert.equal(calls.length, 1);
    assert.match(calls[0].sql, /INSERT INTO turn_traces/);
    assert.match(calls[0].sql, /runtime_release/);
    assert.match(calls[0].sql, /ON CONFLICT \(trace_id\) DO NOTHING/);
    assert.deepEqual(calls[0].params, [
      ROW.traceId,
      "1",
      ROW.sessionKey,
      "main",
      "gpt-5.6-sol",
      // 0170 durable turn dispatch:dispatch_id / request_id 纯展示列;分类阶段登记时未就绪 → NULL
      // (受理成功后由 updateTurnTraceDispatch fire-and-forget 回填)。
      null,
      null,
      null, // control-plane release absent in unit-test cwd
      null, // control-plane commit absent in unit-test cwd
      null, // runtime release
      null, // bundle rev
      null, // client build
    ]);
  });

  it("runtime_release 优先取显式值，缺失时回落 OC_RUNTIME_RELEASE basename 并截断 <= 160", async () => {
    process.env.OC_RUNTIME_RELEASE = "/var/lib/openclaude-v5/runtime-releases/rel-env123456789";
    const calls: Array<{ sql: string; params: unknown[] }> = [];
    const pool = {
      query: (sql: string, params: unknown[]) => {
        calls.push({ sql, params });
        return Promise.resolve({ rows: [] });
      },
    } as unknown as Pool;
    recordTurnTrace(pool, undefined, { ...ROW, runtimeRelease: "rel-label1234567" });
    recordTurnTrace(pool, undefined, { ...ROW, traceId: "6abe495ea308943a99e853649297b1b6" });
    const oversized = `rel-${"x".repeat(200)}`;
    recordTurnTrace(pool, undefined, {
      ...ROW,
      traceId: "7abe495ea308943a99e853649297b1b7",
      runtimeRelease: oversized,
    });
    await new Promise((r) => setImmediate(r));
    assert.equal(calls.length, 3);
    assert.equal(calls[0]!.params[9], "rel-label1234567");
    assert.equal(calls[1]!.params[9], "rel-env123456789");
    assert.equal(typeof calls[2]!.params[9], "string");
    assert.equal((calls[2]!.params[9] as string).length, 160);
    assert.equal(normalizeRuntimeRelease("  /opt/releases/rel-abc/// "), "rel-abc");
    assert.equal(normalizeRuntimeRelease("   "), null);
    assert.equal(resolveRuntimeRelease(null, "/var/lib/openclaude-v5/runtime-releases/rel-999"), "rel-999");
  });

  it("无 pool → 空转不抛(生产未注 pgPool 的形态)", () => {
    assert.doesNotThrow(() => recordTurnTrace(undefined, undefined, ROW));
  });

  it("insert 失败耗尽 3 次 → 只 warn 不抛(观测面不拖垮对话面)", async (t) => {
    t.mock.timers.enable({ apis: ["setTimeout"] });
    let n = 0;
    const warns: Array<{ msg: string; fields?: Record<string, unknown> }> = [];
    const pool = {
      query: () => {
        n += 1;
        return Promise.reject(new Error("pg down"));
      },
    } as unknown as Pool;
    recordTurnTrace(pool, (msg, fields) => warns.push({ msg, fields }), ROW);
    await drainBackoff(t);
    assert.equal(n, TURN_TRACE_DISPATCH_BACKFILL_DELAYS_MS.length);
    assert.equal(warns.length, 1);
    assert.equal(warns[0].msg, "turn-trace record failed");
    assert.equal(warns[0].fields?.attempts, 3);
  });

  it("insert 首次 reject 随后成功 → 最终落库且不 warn", async (t) => {
    t.mock.timers.enable({ apis: ["setTimeout"] });
    let n = 0;
    const warns: string[] = [];
    const pool = {
      query: () => {
        n += 1;
        if (n === 1) return Promise.reject(new Error("pg blip"));
        return Promise.resolve({ rows: [] });
      },
    } as unknown as Pool;
    recordTurnTrace(pool, (msg) => warns.push(msg), ROW);
    await drainBackoff(t);
    assert.equal(n, 2);
    assert.deepEqual(warns, []);
  });

  it("agentId/model 缺省 → 落 NULL", async () => {
    delete process.env.OC_RUNTIME_RELEASE;
    const calls: Array<{ params: unknown[] }> = [];
    const pool = {
      query: (_sql: string, params: unknown[]) => {
        calls.push({ params });
        return Promise.resolve({ rows: [] });
      },
    } as unknown as Pool;
    recordTurnTrace(pool, undefined, { traceId: "t", userId: 2n, sessionKey: "k" });
    await new Promise((r) => setImmediate(r));
    assert.deepEqual(calls[0].params, ["t", "2", "k", null, null, null, null, null, null, null, null, null]);
  });

  it("updateTurnTraceDispatch → COALESCE 回填 dispatch_id/request_id(纯展示,不动主链)", async () => {
    const calls: Array<{ sql: string; params: unknown[] }> = [];
    const pool = {
      query: (sql: string, params: unknown[]) => {
        calls.push({ sql, params });
        return Promise.resolve({ rowCount: 1 });
      },
    } as unknown as Pool;
    updateTurnTraceDispatch(pool, undefined, {
      traceId: "tr-1",
      dispatchId: "11111111-1111-4111-8111-111111111111",
      requestId: "br-1",
    });
    await new Promise((r) => setImmediate(r));
    assert.equal(calls.length, 1);
    assert.match(calls[0].sql, /UPDATE turn_traces/);
    assert.match(calls[0].sql, /COALESCE\(dispatch_id, \$2\)/);
    assert.match(calls[0].sql, /COALESCE\(request_id, \$3\)/);
    assert.deepEqual(calls[0].params, ["tr-1", "11111111-1111-4111-8111-111111111111", "br-1"]);
  });

  it("updateTurnTraceDispatch 无 pool → 空转不抛", () => {
    assert.doesNotThrow(() =>
      updateTurnTraceDispatch(undefined, undefined, { traceId: "t", dispatchId: "d", requestId: "r" }),
    );
  });
});

describe("updateTurnTraceDispatch bounded retry (OCV5-57 B2)", () => {
  it("retries on failure then succeeds without blocking the caller", async (t) => {
    t.mock.timers.enable({ apis: ["setTimeout"] });
    const calls: number[] = [];
    let n = 0;
    const pool = {
      query: () => {
        n += 1;
        calls.push(n);
        if (n < 3) return Promise.reject(new Error("pg blip"));
        return Promise.resolve({ rowCount: 1 });
      },
    } as unknown as Pool;
    const warns: string[] = [];
    updateTurnTraceDispatch(pool, (msg) => warns.push(msg), {
      traceId: "tr-1",
      dispatchId: "11111111-1111-4111-8111-111111111111",
      requestId: "br-1",
    });
    await drainBackoff(t);
    assert.equal(calls.length, 3);
    assert.deepEqual(warns, []);
  });

  it("warns after 3 failed attempts", async (t) => {
    t.mock.timers.enable({ apis: ["setTimeout"] });
    let writes = 0;
    const pool = {
      query: async () => { writes++; throw new Error("pg down"); },
    } as unknown as Pool;
    const warns: Array<{ msg: string; fields?: Record<string, unknown> }> = [];
    updateTurnTraceDispatch(pool, (msg, fields) => warns.push({ msg, fields }), {
      traceId: "tr-2",
      dispatchId: "11111111-1111-4111-8111-111111111111",
      requestId: "br-1",
    });
    await drainBackoff(t);
    assert.equal(writes, 3);
    assert.equal(warns.length, 1);
    assert.equal(warns[0].msg, "turn-trace dispatch backfill failed");
    assert.equal(warns[0].fields?.attempts, 3);
  });
});


describe("OCV5-613 admitted canonical projection", () => {
  it("overwrites wrong identity while keeping dispatch and request COALESCE", async () => {
    let state = { agentId: "wrong", sessionKey: "agent:wrong:webchat:dm:p" };
    const calls: Array<{ sql: string; params: unknown[] }> = [];
    const pool = {
      query: (sql: string, params: unknown[]) => {
        calls.push({ sql, params });
        if (/agent_id = [$]4/.test(sql) && /session_key = [$]5/.test(sql)) {
          state = { agentId: params[3] as string, sessionKey: params[4] as string };
        }
        return Promise.resolve({ rowCount: 1 });
      },
    } as unknown as Pool;
    updateTurnTraceDispatch(pool, undefined, {
      traceId: "tr-613", dispatchId: "11111111-1111-4111-8111-111111111111", requestId: "br-613",
      identity: { agentId: "worker", sessionKey: "agent:worker:webchat:dm:p" },
    });
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal(calls.length, 1);
    assert.match(calls[0]!.sql, /COALESCE[(]dispatch_id, [$]2[)]/);
    assert.match(calls[0]!.sql, /COALESCE[(]request_id, [$]3[)]/);
    assert.deepEqual(state, { agentId: "worker", sessionKey: "agent:worker:webchat:dm:p" });
    assert.deepEqual(calls[0]!.params.slice(0, 3), ["tr-613", "11111111-1111-4111-8111-111111111111", "br-613"]);
  });

  it("retries an empty UPDATE after the early INSERT lands, without blocking", async (t) => {
    t.mock.timers.enable({ apis: ["setTimeout"] });
    const calls: unknown[][] = [];
    let exists = false;
    const warns: string[] = [];
    const pool = {
      query: (_sql: string, params: unknown[]) => {
        calls.push([...params]);
        return Promise.resolve({ rowCount: exists ? 1 : 0 });
      },
    } as unknown as Pool;
    const result = updateTurnTraceDispatch(pool, (msg) => warns.push(msg), {
      traceId: "tr-613-late", dispatchId: "11111111-1111-4111-8111-111111111111", requestId: "br-613",
      identity: { agentId: "main", sessionKey: "agent:main:webchat:dm:p" },
    });
    assert.equal(result, undefined);
    assert.equal(calls.length, 1);
    exists = true;
    await drainBackoff(t);
    assert.equal(calls.length, 2);
    assert.ok(calls.every((params) => params[3] === "main" && params[4] === "agent:main:webchat:dm:p"));
    assert.deepEqual(warns, []);
  });
});
