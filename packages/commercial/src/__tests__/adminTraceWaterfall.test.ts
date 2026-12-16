import { afterEach, describe, test } from "node:test";
import assert from "node:assert/strict";
import type { IncomingMessage, ServerResponse } from "node:http";
import type { Pool, QueryResult, QueryResultRow } from "pg";

import { signAccess } from "../auth/jwt.js";
import { resetPool, setPoolOverride } from "../db/index.js";
import type { QueryRunner } from "../db/queries.js";
import type { CommercialHttpDeps, RequestContext } from "../http/handlers.js";
import { handleAdminTraceLookup } from "../http/admin/audit.js";
import {
  buildTraceWaterfall,
  loadTraceWaterfall,
  type TraceBaseRow,
  type TraceDispatchRow,
  type TraceExtendedRow,
  type TraceFrictionRow,
  type TraceMaterializationRow,
  type TraceRuntimeObsRow,
  type TraceToolAuditRow,
  type TraceUpstreamRow,
} from "../http/admin/traceWaterfallTiming.js";
import { HttpError } from "../http/util.js";

const TEST_JWT_SECRET = "t".repeat(64);
const DISPATCH_UUID = "11111111-2222-4333-8444-555555555555";

function makeBaseRow(overrides: Partial<TraceBaseRow> = {}): TraceBaseRow {
  return {
    trace_id: "tr_20261216_abcd1234",
    user_id: "42",
    session_key: "agent:main:webchat:dm:sess_001",
    agent_id: "main",
    model: "antigravity-gemini-4-neon",
    created_at: new Date("2026-12-16T10:00:00.000Z"),
    ...overrides,
  };
}

function makeExtendedRow(overrides: Partial<TraceExtendedRow> = {}): TraceExtendedRow {
  return {
    dispatch_id: DISPATCH_UUID,
    request_id: "req_abc123",
    control_plane_release: "rel-9a5010c0f",
    control_plane_commit: "9a5010c0f",
    runtime_release: "runtime-v5.2",
    runtime_source_commit: "a".repeat(40),
    runtime_boot_hash: "b".repeat(16),
    bundle_rev: "bundle-20261216",
    client_build: "web-9a5010c",
    first_visible_at: new Date("2026-12-16T10:00:00.620Z"),
    first_visible_kind: "text",
    runtime_total_ms: "1840",
    runtime_tool_calls: 2,
    runtime_observed_at: new Date("2026-12-16T10:00:01.960Z"),
    ...overrides,
  };
}

function makeDispatchRow(overrides: Partial<TraceDispatchRow> = {}): TraceDispatchRow {
  return {
    dispatch_id: DISPATCH_UUID,
    session_id: "sess_001",
    billing_request_id: "bill_req_001",
    attempt_no: 1,
    status: "terminal",
    outcome: "completed",
    failure_code: null,
    conflict_reason: null,
    resolution: null,
    client_notified: true,
    admitted_at: new Date("2026-12-16T10:00:00.000Z"),
    accepted_at: new Date("2026-12-16T10:00:00.120Z"),
    last_attempt_at: new Date("2026-12-16T10:00:00.120Z"),
    terminal_at: new Date("2026-12-16T10:00:02.100Z"),
    visible_at: Date.parse("2026-12-16T10:00:02.000Z"),
    shutdown_ctx: null,
    ...overrides,
  };
}

function makeResult<Row extends QueryResultRow>(rows: Row[]): QueryResult<Row> {
  return {
    rows,
    command: "SELECT",
    rowCount: rows.length,
    oid: 0,
    fields: [],
  };
}

function makeMockRes(): {
  res: ServerResponse;
  getStatus: () => number;
  getJson: () => Record<string, unknown>;
} {
  let statusCode = 200;
  const headers = new Map<string, string>();
  let body = "";
  const res = {
    setHeader(name: string, value: string) {
      headers.set(name.toLowerCase(), String(value));
      return this;
    },
    getHeader(name: string) {
      return headers.get(name.toLowerCase());
    },
    writeHead(code: number) {
      statusCode = code;
      return this;
    },
    end(chunk?: string | Buffer) {
      if (chunk !== undefined) {
        body += Buffer.isBuffer(chunk) ? chunk.toString("utf8") : String(chunk);
      }
      return this;
    },
    get statusCode() {
      return statusCode;
    },
    set statusCode(code: number) {
      statusCode = code;
    },
  } as unknown as ServerResponse;

  return {
    res,
    getStatus: () => statusCode,
    getJson: () => JSON.parse(body) as Record<string, unknown>,
  };
}

afterEach(async () => {
  await resetPool();
});

describe("buildTraceWaterfall — 纯投影与诚实缺省不变量", () => {
  test("全量真实字段时准确计算 6 个阶段耗时、偏移、总时长与元数据", () => {
    const upstreamRows: TraceUpstreamRow[] = [
      {
        request_id: "bill_req_001",
        ttft_ms: 410,
        stream_ms: 1320,
        outcome: "success",
        observed_at: new Date("2026-12-16T10:00:01.850Z"),
      },
    ];
    const materializationRows: TraceMaterializationRow[] = [
      {
        status: "complete",
        attempt: 1,
        last_error: null,
        created_at: new Date("2026-12-16T10:00:02.000Z"),
        updated_at: new Date("2026-12-16T10:00:02.085Z"),
      },
    ];
    const toolAuditRows: TraceToolAuditRow[] = [
      {
        tool: "Read",
        duration_ms: 140,
        success: true,
        error_msg: null,
        occurred_at: new Date("2026-12-16T10:00:00.900Z"),
      },
      {
        tool: "Grep",
        duration_ms: 95,
        success: true,
        error_msg: null,
        occurred_at: new Date("2026-12-16T10:00:01.100Z"),
      },
    ];

    const wf = buildTraceWaterfall({
      base: makeBaseRow(),
      extended: makeExtendedRow(),
      dispatch: makeDispatchRow(),
      upstreamRows,
      runtimeObs: null,
      materializationRows,
      toolAuditRows,
      frictionRows: [],
    });

    assert.equal(wf.schemaVersion, 1);
    assert.equal(wf.traceId, "tr_20261216_abcd1234");
    assert.equal(wf.totalDurationMs, 2100);
    assert.equal(wf.measuredStageCount, 6);
    assert.equal(wf.missingStageCount, 0);
    assert.deepEqual(wf.gaps, []);

    const byKey = Object.fromEntries(wf.stages.map((s) => [s.key, s]));
    assert.equal(byKey.queue?.durationMs, 120);
    assert.equal(byKey.queue?.offsetMs, 0);
    assert.equal(byKey.queue?.status, "ok");

    assert.equal(byKey.routing?.durationMs, 410);
    assert.equal(byKey.routing?.offsetMs, 120);
    assert.equal(byKey.routing?.status, "ok");

    assert.equal(byKey.first_visible?.durationMs, 500);
    assert.equal(byKey.first_visible?.offsetMs, 120);
    assert.equal(byKey.first_visible?.status, "ok");

    assert.equal(byKey.engine?.durationMs, 1840);
    assert.equal(byKey.engine?.offsetMs, 120);
    assert.equal(byKey.engine?.status, "ok");

    assert.equal(byKey.tools?.durationMs, 235);
    assert.equal(byKey.tools?.offsetMs, 900);
    assert.equal(byKey.tools?.status, "ok");

    assert.equal(byKey.persist?.durationMs, 85);
    assert.equal(byKey.persist?.offsetMs, 2000);
    assert.equal(byKey.persist?.status, "ok");

    assert.equal(wf.metadata.dispatchId, DISPATCH_UUID);
    assert.equal(wf.metadata.controlPlaneCommit, "9a5010c0f");
    assert.equal(wf.metadata.runtimeToolCalls, 2);
    assert.equal(wf.metadata.materializationStatus, "complete");
    assert.ok(wf.sources.includes("turn_traces"));
    assert.ok(wf.sources.includes("turn_dispatches"));
    assert.ok(wf.sources.includes("turn_upstream_performance"));
    assert.ok(wf.sources.includes("turn_tape_materialization_jobs"));
    assert.ok(wf.sources.includes("agent_audit"));
  });

  test("仅存在基础 turn_traces 行时，所有缺字段阶段诚实返回 durationMs: null 与 status: missing", () => {
    const wf = buildTraceWaterfall({
      base: makeBaseRow(),
      extended: null,
      dispatch: null,
      upstreamRows: [],
      runtimeObs: null,
      materializationRows: [],
      toolAuditRows: [],
      frictionRows: [],
    });

    assert.equal(wf.measuredStageCount, 0);
    assert.equal(wf.missingStageCount, 6);
    assert.equal(wf.totalDurationMs, null);
    for (const stage of wf.stages) {
      assert.equal(stage.durationMs, null, `${stage.key} 不得造假`);
      assert.equal(stage.status, "missing", `${stage.key} 必须标为 missing`);
    }
    assert.ok(wf.gaps.includes("missing:turn_dispatches"));
    assert.deepEqual(wf.sources, ["turn_traces"]);
  });

  test("时钟乱序（结束早于开始）诚实降级为 missing 并记录 out-of-order gap", () => {
    const wf = buildTraceWaterfall({
      base: makeBaseRow(),
      extended: makeExtendedRow({
        first_visible_at: new Date("2026-12-16T09:59:59.000Z"),
        runtime_total_ms: null,
        runtime_tool_calls: 3,
      }),
      dispatch: makeDispatchRow({
        admitted_at: new Date("2026-12-16T10:00:05.000Z"),
        accepted_at: new Date("2026-12-16T10:00:01.000Z"),
        terminal_at: null,
        visible_at: null,
      }),
      upstreamRows: [],
      runtimeObs: null,
      materializationRows: [],
      toolAuditRows: [],
      frictionRows: [],
    });

    const byKey = Object.fromEntries(wf.stages.map((s) => [s.key, s]));
    assert.equal(byKey.queue?.durationMs, null);
    assert.equal(byKey.queue?.status, "missing");
    assert.equal(byKey.first_visible?.durationMs, null);
    assert.equal(byKey.first_visible?.status, "missing");
    // runtime_tool_calls = 3 但 agent_audit 无分项耗时 → 诚实 missing
    assert.equal(byKey.tools?.durationMs, null);
    assert.equal(byKey.tools?.status, "missing");
    assert.match(byKey.tools?.detail ?? "", /3 次工具调用/);
    assert.ok(wf.gaps.some((g) => g.startsWith("out-of-order:queue")));
    assert.ok(wf.gaps.some((g) => g.startsWith("out-of-order:first_visible")));
  });

  test("错误码、冲突原因、恢复动作、重试与产品摩擦标签完整聚合且不丢信号", () => {
    const runtimeObs: TraceRuntimeObsRow = {
      duration_ms: 950,
      tool_calls: 0,
      runtime_release: "rt-fallback",
      runtime_source_commit: "c".repeat(40),
      runtime_boot_hash: "d".repeat(16),
      observed_at: new Date("2026-12-16T10:00:01.200Z"),
    };
    const frictionRows: TraceFrictionRow[] = [
      {
        surface: "chat",
        stage: "stream",
        code: "WS_RECONNECT",
        outcome: "recovered",
        attempts: 2,
        latency_ms: 340,
      },
    ];
    const wf = buildTraceWaterfall({
      base: makeBaseRow(),
      extended: makeExtendedRow({ runtime_total_ms: null, runtime_tool_calls: null }),
      dispatch: makeDispatchRow({
        attempt_no: 2,
        outcome: "executed_error",
        failure_code: "UPSTREAM_TIMEOUT",
        conflict_reason: "LATE_TAPE",
        resolution: "auto_reconciled",
        shutdown_ctx: { gatewayExitReason: "SERVICE_RESTART" },
      }),
      upstreamRows: [
        {
          request_id: "bill_req_001",
          ttft_ms: 300,
          stream_ms: 800,
          outcome: "error",
          observed_at: new Date("2026-12-16T10:00:01.100Z"),
        },
      ],
      runtimeObs,
      materializationRows: [
        {
          status: "failed",
          attempt: 3,
          last_error: "disk timeout",
          created_at: new Date("2026-12-16T10:00:02.000Z"),
          updated_at: new Date("2026-12-16T10:00:02.400Z"),
        },
      ],
      toolAuditRows: [],
      frictionRows,
    });

    const byKey = Object.fromEntries(wf.stages.map((s) => [s.key, s]));
    // runtimeObs 回填引擎耗时与 0 工具调用
    assert.equal(byKey.engine?.durationMs, 950);
    assert.equal(byKey.engine?.status, "error");
    assert.equal(byKey.tools?.durationMs, 0);
    assert.equal(byKey.tools?.status, "ok");
    assert.equal(byKey.persist?.durationMs, 400);
    assert.equal(byKey.persist?.status, "error");

    const codes = wf.tags.map((t) => `${t.kind}:${t.code}`);
    assert.ok(codes.includes("error:UPSTREAM_TIMEOUT"));
    assert.ok(codes.includes("error:LATE_TAPE"));
    assert.ok(codes.includes("recovery:auto_reconciled"));
    assert.ok(codes.includes("recovery:ATTEMPT_2"));
    assert.ok(codes.includes("recovery:SERVICE_RESTART"));
    assert.ok(codes.includes("error:UPSTREAM_ERROR"));
    assert.ok(codes.includes("error:MATERIALIZATION_FAILED"));
    assert.ok(codes.includes("recovery:WS_RECONNECT"));
  });

  test("P1 #09: agent_audit 仅采到失败样本（如 10s 成功 + 100ms 失败）时总工具耗时诚实标 missing，不把失败样本画成总时长", () => {
    const failedSample: TraceToolAuditRow[] = [
      {
        tool: "Bash",
        duration_ms: 100,
        success: false,
        error_msg: "exit 1",
        occurred_at: new Date("2026-12-16T10:00:10.100Z"),
      },
    ];
    const wf = buildTraceWaterfall({
      base: makeBaseRow(),
      extended: makeExtendedRow({ runtime_tool_calls: 2, runtime_total_ms: "10200" }),
      dispatch: makeDispatchRow(),
      upstreamRows: [],
      runtimeObs: null,
      materializationRows: [],
      toolAuditRows: failedSample,
      frictionRows: [],
    });

    const tools = wf.stages.find((s) => s.key === "tools");
    assert.equal(tools?.durationMs, null, "不得把 100ms 失败样本伪装为 2 次调用的总耗时");
    assert.equal(tools?.status, "missing");
    assert.equal(tools?.offsetMs, null);
    assert.equal(tools?.startedAt, null);
    assert.equal(tools?.endedAt, null);
    assert.equal(
      tools?.detail,
      "共 2 次调用，仅采到 1 条失败样本（失败样本耗时 100ms），总耗时未采集",
    );
    assert.ok(wf.gaps.includes("partial:agent_audit_failure_only"));
    assert.ok(wf.tags.some((t) => t.kind === "error" && t.code === "TOOL_AUDIT_FAILED"));

    // 即使未知 runtime_tool_calls，仅有失败样本时同样缺少成功调用证据，必须标 missing
    const wfUnknownTotal = buildTraceWaterfall({
      base: makeBaseRow(),
      extended: makeExtendedRow({ runtime_tool_calls: null }),
      dispatch: makeDispatchRow(),
      upstreamRows: [],
      runtimeObs: null,
      materializationRows: [],
      toolAuditRows: failedSample,
      frictionRows: [],
    });
    const toolsUnknown = wfUnknownTotal.stages.find((s) => s.key === "tools");
    assert.equal(toolsUnknown?.durationMs, null);
    assert.equal(toolsUnknown?.status, "missing");
    assert.match(toolsUnknown?.detail ?? "", /仅采到 1 条失败样本（失败样本耗时 100ms）/);
    assert.match(toolsUnknown?.detail ?? "", /总耗时未采集/);

    // 完整成功单样本时，endedAt 必须体现真实 duration_ms，不再把起止设为同一时刻
    const wfSingleComplete = buildTraceWaterfall({
      base: makeBaseRow(),
      extended: makeExtendedRow({ runtime_tool_calls: 1 }),
      dispatch: makeDispatchRow(),
      upstreamRows: [],
      runtimeObs: null,
      materializationRows: [],
      toolAuditRows: [
        {
          tool: "Read",
          duration_ms: 140,
          success: true,
          error_msg: null,
          occurred_at: new Date("2026-12-16T10:00:00.900Z"),
        },
      ],
      frictionRows: [],
    });
    const toolsSingle = wfSingleComplete.stages.find((s) => s.key === "tools");
    assert.equal(toolsSingle?.durationMs, 140);
    assert.equal(toolsSingle?.status, "ok");
    assert.equal(toolsSingle?.startedAt, "2026-12-16T10:00:00.900Z");
    assert.equal(toolsSingle?.endedAt, "2026-12-16T10:00:01.040Z");
  });
});

describe("loadTraceWaterfall — 参数化查询与可选表缺失降级", () => {
  test("当部分可选表缺失（PG 42P01/42703）时诚实记录 schema_unavailable 而不抛错", async () => {
    const queriesSeen: Array<{ sql: string; params: readonly unknown[] }> = [];
    const runner: QueryRunner = {
      async query<Row extends QueryResultRow>(sql: string, params: readonly unknown[] = []) {
        queriesSeen.push({ sql, params });
        if (sql.includes("FROM turn_traces")) {
          return makeResult([makeExtendedRow({ dispatch_id: null }) as unknown as Row]);
        }
        if (sql.includes("FROM turn_dispatches")) {
          return makeResult([makeDispatchRow() as unknown as Row]);
        }
        if (sql.includes("FROM turn_upstream_performance")) {
          const err = Object.assign(new Error("relation does not exist"), { code: "42P01" });
          throw err;
        }
        if (sql.includes("FROM product_friction_events")) {
          const err = Object.assign(new Error("column does not exist"), { code: "42703" });
          throw err;
        }
        return makeResult<Row>([]);
      },
    };

    const wf = await loadTraceWaterfall(makeBaseRow(), runner);
    assert.equal(wf.metadata.dispatchId, DISPATCH_UUID);
    assert.ok(wf.gaps.includes("schema_unavailable:turn_upstream_performance"));
    assert.ok(wf.gaps.includes("schema_unavailable:product_friction_events"));
    assert.ok(queriesSeen.length >= 6);
    for (const q of queriesSeen) {
      assert.ok(q.sql.includes("$1"), "所有查询必须走 $1 参数化绑定");
      assert.ok(!q.sql.includes(makeBaseRow().trace_id), "禁止将 traceId 拼入 SQL 文本");
    }
  });

  test("P1 #08: 可选慢表超时走独立短预算降级为 timeout:<source> 且窄化索引条件不拖死主链路", async () => {
    const queriesSeen: Array<{ sql: string; params: readonly unknown[] }> = [];
    const runner: QueryRunner = {
      async query<Row extends QueryResultRow>(sql: string, params: readonly unknown[] = []) {
        queriesSeen.push({ sql, params });
        if (sql.includes("FROM turn_traces")) {
          return makeResult([makeExtendedRow({ dispatch_id: null, request_id: "bill_req_001" }) as unknown as Row]);
        }
        if (sql.includes("FROM turn_dispatches")) {
          return makeResult([makeDispatchRow() as unknown as Row]);
        }
        if (sql.includes("FROM product_friction_events")) {
          // 模拟无索引慢表卡顿，必须被独立短超时切断
          await new Promise((resolve) => {
            const t = setTimeout(resolve, 5000);
            t.unref?.();
          });
          return makeResult<Row>([]);
        }
        if (sql.includes("FROM turn_tape_materialization_jobs")) {
          const err = Object.assign(new Error("canceling statement due to statement timeout"), {
            code: "57014",
          });
          throw err;
        }
        return makeResult<Row>([]);
      },
    };

    const started = Date.now();
    const wf = await loadTraceWaterfall(makeBaseRow(), runner, { optionalQueryTimeoutMs: 40 });
    const elapsed = Date.now() - started;

    assert.ok(elapsed < 1000, `可选慢查询必须被短超时截断，实际耗时 ${elapsed}ms`);
    assert.equal(wf.metadata.dispatchId, DISPATCH_UUID);
    assert.ok(wf.gaps.includes("timeout:product_friction_events"));
    assert.ok(wf.gaps.includes("timeout:turn_tape_materialization_jobs"));

    // 验证静态 SQL 利用已有索引窄化扫描范围
    const dispatchQuery = queriesSeen.find((q) => q.sql.includes("FROM turn_dispatches"));
    assert.ok(dispatchQuery?.sql.includes("billing_request_id = $1"), "无 dispatch_id 但有 request_id 时优先命中 billing_request_id 唯一索引");
    const matQuery = queriesSeen.find((q) => q.sql.includes("FROM turn_tape_materialization_jobs"));
    assert.ok(matQuery?.sql.includes("session_id = $2"), "物化表查询应带 session_id 前导索引条件");
    const frictionQuery = queriesSeen.find((q) => q.sql.includes("FROM product_friction_events"));
    assert.ok(frictionQuery?.sql.includes("user_id = $2::bigint"), "摩擦事件查询应带 user_id 索引条件");
    assert.ok(frictionQuery?.sql.includes("created_at >="), "摩擦事件查询应带 created_at 时间窗");
  });
});

describe("handleAdminTraceLookup — 非破坏响应扩展", () => {
  test("200 响应保留原有 trace 全部 7 个字段并附加 waterfall；404/400 行为不变", async () => {
    const { token: adminToken } = await signAccess(
      { sub: "1", role: "admin" },
      TEST_JWT_SECRET,
    );
    const deps = { jwtSecret: TEST_JWT_SECRET } as unknown as CommercialHttpDeps;
    const ctx = {} as RequestContext;

    const capturedLookupSql: string[] = [];
    const fakePool = {
      async end() {},
      async query<Row extends QueryResultRow>(sql: string, params: unknown[] = []) {
        const id = String(params[0] ?? "");
        if (sql.includes("LEFT JOIN users u")) {
          capturedLookupSql.push(sql);
          if (id === "tr_missing_9999") return makeResult<Row>([]);
          return makeResult([
            {
              ...makeBaseRow({ trace_id: id }),
              username: "alice",
            } as unknown as Row,
          ]);
        }
        if (sql.includes("FROM turn_traces")) {
          return makeResult([makeExtendedRow() as unknown as Row]);
        }
        if (sql.includes("FROM turn_dispatches")) {
          return makeResult([makeDispatchRow() as unknown as Row]);
        }
        return makeResult<Row>([]);
      },
    } as unknown as Pool;
    setPoolOverride(fakePool);

    // 1. 合法 traceId → 200 且保留 trace + 新增 waterfall
    const okRes = makeMockRes();
    const okReq = {
      url: "/api/admin/trace/tr_20261216_abcd1234",
      headers: { host: "localhost", authorization: `Bearer ${adminToken}` },
    } as IncomingMessage;
    await handleAdminTraceLookup(okReq, okRes.res, ctx, deps);
    assert.equal(okRes.getStatus(), 200);
    // users 表无 username 列，防止回退成 u.username 触发线上 500
    assert.equal(capturedLookupSql.length, 1);
    assert.doesNotMatch(capturedLookupSql[0], /\bu\.username\b/);
    assert.match(capturedLookupSql[0], /COALESCE\(NULLIF\(u\.display_name,\s*''\),\s*u\.email\)\s+AS\s+username/i);
    const body = okRes.getJson();
    assert.deepEqual(body.trace, {
      trace_id: "tr_20261216_abcd1234",
      user_id: "42",
      username: "alice",
      session_key: "agent:main:webchat:dm:sess_001",
      agent_id: "main",
      model: "antigravity-gemini-4-neon",
      created_at: "2026-12-16T10:00:00.000Z",
    });
    const wf = body.waterfall as Record<string, unknown>;
    assert.equal(wf.schemaVersion, 1);
    assert.equal(wf.traceId, "tr_20261216_abcd1234");
    assert.equal(wf.totalDurationMs, 2100);
    assert.equal(Array.isArray(wf.stages), true);

    // 2. 不存在的 traceId → 404 NOT_FOUND
    const missRes = makeMockRes();
    const missReq = {
      url: "/api/admin/trace/tr_missing_9999",
      headers: { host: "localhost", authorization: `Bearer ${adminToken}` },
    } as IncomingMessage;
    await assert.rejects(
      () => handleAdminTraceLookup(missReq, missRes.res, ctx, deps),
      (err: unknown) => err instanceof HttpError && err.status === 404 && err.code === "NOT_FOUND",
    );

    // 3. 非法格式 traceId → 400 VALIDATION
    const badRes = makeMockRes();
    const badReq = {
      url: "/api/admin/trace/bad!",
      headers: { host: "localhost", authorization: `Bearer ${adminToken}` },
    } as IncomingMessage;
    await assert.rejects(
      () => handleAdminTraceLookup(badReq, badRes.res, ctx, deps),
      (err: unknown) => err instanceof HttpError && err.status === 400 && err.code === "VALIDATION",
    );
  });
});
