import "@testing-library/jest-dom/vitest";
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { StrictMode } from "react";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { ApiError } from "../../../lib/api/http";
import {
  type TraceWaterfallLookupResponse,
  buildTraceLookupUrl,
  isValidTraceId,
  lookupTraceWaterfall,
} from "../../../lib/api/traceWaterfallApi";
import { adminSession } from "../../auth";
import { getAdminPage } from "../../registry";
import { parseAdminHash } from "../../router";
import { adminTabKeys, getAdminPageMeta } from "../../routesMeta";
import { TraceWaterfallView } from "./TraceWaterfallView";
import TraceWaterfallPage, { extractTraceIdFromLocation } from "./index";
import { buildDiagnosticSummary } from "./types";

const { mockFetchAuthenticatedJson } = vi.hoisted(() => ({
  mockFetchAuthenticatedJson: vi.fn(),
}));

vi.mock("../../../lib/api/http", async () => {
  const actual = await vi.importActual<typeof import("../../../lib/api/http")>(
    "../../../lib/api/http",
  );
  return {
    ...actual,
    fetchAuthenticatedJson: (...args: unknown[]) => mockFetchAuthenticatedJson(...args),
  };
});

function makeFullLookupResponse(
  overrides: Partial<TraceWaterfallLookupResponse> = {},
): TraceWaterfallLookupResponse {
  return {
    trace: {
      trace_id: "tr_20261216_abcd1234",
      user_id: "42",
      username: "alice",
      session_key: "agent:main:webchat:dm:sess_001",
      agent_id: "main",
      model: "antigravity-gemini-4-neon",
      created_at: "2026-12-16T10:00:00.000Z",
    },
    waterfall: {
      schemaVersion: 1,
      traceId: "tr_20261216_abcd1234",
      anchorStartAt: "2026-12-16T10:00:00.000Z",
      anchorEndAt: "2026-12-16T10:00:02.100Z",
      totalDurationMs: 2100,
      measuredStageCount: 6,
      missingStageCount: 0,
      stages: [
        {
          key: "queue",
          label: "队列准入",
          offsetMs: 0,
          durationMs: 120,
          status: "ok",
          startedAt: "2026-12-16T10:00:00.000Z",
          endedAt: "2026-12-16T10:00:00.120Z",
          source: "turn_dispatches(admitted_at→accepted_at)",
          detail: "受理入队至网关接单",
        },
        {
          key: "routing",
          label: "路由与上游首包",
          offsetMs: 120,
          durationMs: 410,
          status: "ok",
          startedAt: "2026-12-16T10:00:00.120Z",
          endedAt: "2026-12-16T10:00:00.530Z",
          source: "turn_upstream_performance.ttft_ms",
          detail: "上游建连至首包 TTFT",
        },
        {
          key: "first_visible",
          label: "首字可见",
          offsetMs: 120,
          durationMs: 500,
          status: "ok",
          startedAt: "2026-12-16T10:00:00.120Z",
          endedAt: "2026-12-16T10:00:00.620Z",
          source: "turn_dispatches.accepted_at→turn_traces.first_visible_at",
          detail: "首现内容类型: text",
        },
        {
          key: "engine",
          label: "引擎执行",
          offsetMs: 120,
          durationMs: 1840,
          status: "ok",
          startedAt: "2026-12-16T10:00:00.120Z",
          endedAt: "2026-12-16T10:00:01.960Z",
          source: "turn_traces.runtime_total_ms",
          detail: "运行态总耗时（含上游流式累计 1320 ms）",
        },
        {
          key: "tools",
          label: "工具调用",
          offsetMs: 900,
          durationMs: 235,
          status: "ok",
          startedAt: "2026-12-16T10:00:00.900Z",
          endedAt: "2026-12-16T10:00:01.135Z",
          source: "agent_audit.duration_ms",
          detail: "审计 2 次 · 运行态总调用 2 次",
        },
        {
          key: "persist",
          label: "落盘与物化",
          offsetMs: 2000,
          durationMs: 85,
          status: "ok",
          startedAt: "2026-12-16T10:00:02.000Z",
          endedAt: "2026-12-16T10:00:02.085Z",
          source: "turn_tape_materialization_jobs(created_at→updated_at)",
          detail: "物化完成（1 个作业）",
        },
      ],
      metadata: {
        dispatchId: "11111111-2222-4333-8444-555555555555",
        requestId: "req_abc123",
        billingRequestId: "bill_req_001",
        sessionId: "sess_001",
        attemptNo: 2,
        dispatchStatus: "terminal",
        dispatchOutcome: "completed",
        failureCode: null,
        conflictReason: null,
        resolution: "auto_reconciled",
        clientNotified: true,
        firstVisibleKind: "text",
        runtimeToolCalls: 2,
        runtimeTotalMs: 1840,
        upstreamCalls: 1,
        upstreamTtftMs: 410,
        upstreamStreamMs: 1320,
        upstreamOutcome: "success",
        materializationStatus: "complete",
        controlPlaneRelease: "rel-9a5010c0f",
        controlPlaneCommit: "9a5010c0f",
        runtimeRelease: "runtime-v5.2",
        runtimeSourceCommit: "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
        runtimeBootHash: "bbbbbbbbbbbbbbbb",
        bundleRev: "bundle-20261216",
        clientBuild: "web-9a5010c",
      },
      tags: [
        {
          kind: "status",
          code: "COMPLETED",
          label: "调度终态: completed",
          source: "turn_dispatches.outcome",
        },
        {
          kind: "recovery",
          code: "WS_RECONNECT",
          label: "chat/stream · recovered (2次)",
          source: "product_friction_events",
        },
      ],
      gaps: [],
      sources: [
        "turn_traces",
        "turn_dispatches",
        "turn_upstream_performance",
        "turn_tape_materialization_jobs",
        "agent_audit",
      ],
    },
    ...overrides,
  };
}

beforeEach(() => {
  vi.clearAllMocks();
  window.location.hash = "#tab=traceWaterfall";
});

afterEach(() => {
  cleanup();
});

describe("traceWaterfallApi 与 URL hash 解析", () => {
  test("traceId 校验、URL 构造与 hash 参数提取兼容 &traceId= 与 ?traceId=", async () => {
    expect(isValidTraceId("tr_20261216_abcd1234")).toBe(true);
    expect(isValidTraceId("short")).toBe(false);
    expect(isValidTraceId("bad trace!")).toBe(false);
    expect(buildTraceLookupUrl(" tr_20261216_abcd1234 ")).toBe(
      "/api/admin/trace/tr_20261216_abcd1234",
    );

    expect(extractTraceIdFromLocation("#tab=traceWaterfall?traceId=tr_from_qmark_01")).toBe(
      "tr_from_qmark_01",
    );
    expect(extractTraceIdFromLocation("#tab=traceWaterfall&traceId=tr_from_amp_02")).toBe(
      "tr_from_amp_02",
    );
    expect(extractTraceIdFromLocation("#tab=traceWaterfall", "?traceId=tr_from_search_03")).toBe(
      "tr_from_search_03",
    );

    const payload = makeFullLookupResponse();
    mockFetchAuthenticatedJson.mockResolvedValueOnce(payload);
    const res = await lookupTraceWaterfall(adminSession, "tr_20261216_abcd1234");
    expect(res).toBe(payload);
    expect(mockFetchAuthenticatedJson).toHaveBeenCalledWith(
      adminSession,
      "/api/admin/trace/tr_20261216_abcd1234",
      { method: "GET", signal: undefined },
    );
  });
});

describe("TraceWaterfallView 纯展示层", () => {
  test("空态与加载态正确渲染且禁用复制摘要按钮", () => {
    const { rerender } = render(
      <TraceWaterfallView
        query=""
        activeTraceId={null}
        data={null}
        loading={false}
        notFound={false}
        error={null}
        copiedSummary={false}
        onQueryChange={vi.fn()}
        onSubmit={vi.fn()}
        onClear={vi.fn()}
        onRefresh={vi.fn()}
        onCopySummary={vi.fn()}
      />,
    );

    expect(screen.getByTestId("trace-waterfall-empty")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: /复制诊断摘要/ })).toBeDisabled();

    rerender(
      <TraceWaterfallView
        query="tr_20261216_abcd1234"
        activeTraceId="tr_20261216_abcd1234"
        data={null}
        loading={true}
        notFound={false}
        error={null}
        copiedSummary={false}
        onQueryChange={vi.fn()}
        onSubmit={vi.fn()}
        onClear={vi.fn()}
        onRefresh={vi.fn()}
        onCopySummary={vi.fn()}
      />,
    );

    expect(screen.getByTestId("trace-waterfall-loading")).toBeInTheDocument();
    expect(screen.queryByTestId("trace-waterfall-empty")).not.toBeInTheDocument();
  });

  test("成功态完整渲染 6 阶段瀑布条、元数据详情与错误/恢复标签", () => {
    const full = makeFullLookupResponse();
    render(
      <TraceWaterfallView
        query={full.trace.trace_id}
        activeTraceId={full.trace.trace_id}
        data={full}
        loading={false}
        notFound={false}
        error={null}
        copiedSummary={false}
        onQueryChange={vi.fn()}
        onSubmit={vi.fn()}
        onClear={vi.fn()}
        onRefresh={vi.fn()}
        onCopySummary={vi.fn()}
      />,
    );

    expect(screen.getByTestId("trace-waterfall-result")).toBeInTheDocument();
    expect(screen.getAllByText("2.10 s").length).toBeGreaterThanOrEqual(1);
    expect(screen.getByText("6 / 6")).toBeInTheDocument();

    const timeline = screen.getByTestId("trace-waterfall-timeline");
    for (const key of ["queue", "routing", "first_visible", "engine", "tools", "persist"]) {
      expect(within(timeline).getByTestId(`waterfall-stage-${key}`)).toHaveAttribute(
        "data-stage-status",
        "ok",
      );
      expect(within(timeline).getByTestId(`waterfall-bar-${key}`)).toBeInTheDocument();
    }

    const tags = screen.getByTestId("trace-waterfall-tags");
    expect(within(tags).getByText("WS_RECONNECT")).toBeInTheDocument();
    expect(within(tags).getByText("COMPLETED")).toBeInTheDocument();

    const metadata = screen.getByTestId("trace-waterfall-metadata");
    expect(within(metadata).getByText("alice")).toBeInTheDocument();
    expect(within(metadata).getByText("antigravity-gemini-4-neon")).toBeInTheDocument();
    expect(within(metadata).getByText("web-9a5010c")).toBeInTheDocument();

    const summary = buildDiagnosticSummary(full);
    expect(summary).toContain("tr_20261216_abcd1234");
    expect(summary).toContain("队列准入");
    expect(summary).toContain("WS_RECONNECT");
  });

  test("缺字段与旧版仅返回 trace 响应时诚实降级为「未采集」，绝不绘制伪条", () => {
    const partial = makeFullLookupResponse({
      waterfall: {
        ...makeFullLookupResponse().waterfall!,
        totalDurationMs: null,
        measuredStageCount: 1,
        missingStageCount: 5,
        stages: [
          {
            key: "queue",
            label: "队列准入",
            offsetMs: 0,
            durationMs: 90,
            status: "ok",
            startedAt: "2026-12-16T10:00:00.000Z",
            endedAt: "2026-12-16T10:00:00.090Z",
            source: "turn_dispatches(admitted_at→accepted_at)",
            detail: "受理入队至网关接单",
          },
          {
            key: "routing",
            label: "路由与上游首包",
            offsetMs: null,
            durationMs: null,
            status: "missing",
            startedAt: null,
            endedAt: null,
            source: "turn_upstream_performance.ttft_ms",
            detail: "未关联 turn_upstream_performance 记录",
          },
          {
            key: "first_visible",
            label: "首字可见",
            offsetMs: null,
            durationMs: null,
            status: "missing",
            startedAt: null,
            endedAt: null,
            source: "turn_traces.first_visible_at",
            detail: "未采集 first_visible_at",
          },
          {
            key: "engine",
            label: "引擎执行",
            offsetMs: null,
            durationMs: null,
            status: "missing",
            startedAt: null,
            endedAt: null,
            source: "turn_traces.runtime_total_ms",
            detail: "未采集引擎执行耗时",
          },
          {
            key: "tools",
            label: "工具调用",
            offsetMs: null,
            durationMs: null,
            status: "missing",
            startedAt: null,
            endedAt: null,
            source: "agent_audit.duration_ms",
            detail: "未采集工具调用耗时",
          },
          {
            key: "persist",
            label: "落盘与物化",
            offsetMs: null,
            durationMs: null,
            status: "missing",
            startedAt: null,
            endedAt: null,
            source: "turn_tape_materialization_jobs",
            detail: "未采集物化作业",
          },
        ],
        gaps: ["schema_unavailable:turn_upstream_performance"],
      },
    });

    const { rerender } = render(
      <TraceWaterfallView
        query={partial.trace.trace_id}
        activeTraceId={partial.trace.trace_id}
        data={partial}
        loading={false}
        notFound={false}
        error={null}
        copiedSummary={false}
        onQueryChange={vi.fn()}
        onSubmit={vi.fn()}
        onClear={vi.fn()}
        onRefresh={vi.fn()}
        onCopySummary={vi.fn()}
      />,
    );

    const timeline = screen.getByTestId("trace-waterfall-timeline");
    expect(within(timeline).getByTestId("waterfall-bar-queue")).toBeInTheDocument();
    expect(within(timeline).queryByTestId("waterfall-bar-routing")).not.toBeInTheDocument();
    expect(within(timeline).getByTestId("waterfall-stage-routing")).toHaveAttribute(
      "data-stage-status",
      "missing",
    );
    expect(within(timeline).getByText("schema_unavailable:turn_upstream_performance")).toBeInTheDocument();

    // 旧版仅返回 { trace } 时同样诚实降级
    rerender(
      <TraceWaterfallView
        query={partial.trace.trace_id}
        activeTraceId={partial.trace.trace_id}
        data={{ trace: partial.trace }}
        loading={false}
        notFound={false}
        error={null}
        copiedSummary={false}
        onQueryChange={vi.fn()}
        onSubmit={vi.fn()}
        onClear={vi.fn()}
        onRefresh={vi.fn()}
        onCopySummary={vi.fn()}
      />,
    );
    expect(screen.getByText("0 / 6")).toBeInTheDocument();
    expect(screen.getByText("missing:waterfall_payload")).toBeInTheDocument();
  });

  test("P1 #09: 工具阶段仅采到失败样本时诚实标为「未采集」不画假条，同时展示失败样本说明与错误标签", () => {
    const payload = makeFullLookupResponse();
    const wf = payload.waterfall!;
    const failureOnlyPayload: TraceWaterfallLookupResponse = {
      ...payload,
      waterfall: {
        ...wf,
        measuredStageCount: 5,
        missingStageCount: 1,
        gaps: ["partial:agent_audit_failure_only"],
        tags: [
          ...wf.tags,
          {
            kind: "error",
            code: "TOOL_AUDIT_FAILED",
            label: "工具失败 1 次（Bash）",
            source: "agent_audit.success",
          },
        ],
        stages: wf.stages.map((stage) =>
          stage.key === "tools"
            ? {
                ...stage,
                offsetMs: null,
                durationMs: null,
                status: "missing",
                startedAt: null,
                endedAt: null,
                source: "agent_audit.duration_ms(failure_samples_only)",
                detail: "共 2 次调用，仅采到 1 条失败样本（失败样本耗时 100ms），总耗时未采集",
              }
            : stage,
        ),
      },
    };

    render(
      <TraceWaterfallView
        query={payload.trace.trace_id}
        activeTraceId={payload.trace.trace_id}
        data={failureOnlyPayload}
        loading={false}
        notFound={false}
        error={null}
        copiedSummary={false}
        onQueryChange={vi.fn()}
        onSubmit={vi.fn()}
        onClear={vi.fn()}
        onRefresh={vi.fn()}
        onCopySummary={vi.fn()}
      />,
    );

    const toolsRow = screen.getByTestId("waterfall-stage-tools");
    expect(toolsRow).toHaveAttribute("data-stage-status", "missing");
    expect(within(toolsRow).queryByTestId("waterfall-bar-tools")).toBeNull();
    expect(within(toolsRow).getAllByText("未采集").length).toBeGreaterThanOrEqual(1);
    expect(
      within(toolsRow).getByText("共 2 次调用，仅采到 1 条失败样本（失败样本耗时 100ms），总耗时未采集"),
    ).toBeInTheDocument();
    expect(screen.getByText("TOOL_AUDIT_FAILED")).toBeInTheDocument();
    expect(screen.getByText("partial:agent_audit_failure_only")).toBeInTheDocument();
  });

  test("404 告警与服务端报错重试按钮正确展示", () => {
    const onRefresh = vi.fn();
    const { rerender } = render(
      <TraceWaterfallView
        query="tr_missing_9999"
        activeTraceId="tr_missing_9999"
        data={null}
        loading={false}
        notFound={true}
        error={null}
        copiedSummary={false}
        onQueryChange={vi.fn()}
        onSubmit={vi.fn()}
        onClear={vi.fn()}
        onRefresh={onRefresh}
        onCopySummary={vi.fn()}
      />,
    );
    expect(screen.getByText("未找到该 Trace 记录")).toBeInTheDocument();

    rerender(
      <TraceWaterfallView
        query="tr_error_5000"
        activeTraceId="tr_error_5000"
        data={null}
        loading={false}
        notFound={false}
        error="追踪查询服务暂不可用"
        copiedSummary={false}
        onQueryChange={vi.fn()}
        onSubmit={vi.fn()}
        onClear={vi.fn()}
        onRefresh={onRefresh}
        onCopySummary={vi.fn()}
      />,
    );
    expect(screen.getByText("追踪查询服务暂不可用")).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "重试反查" }));
    expect(onRefresh).toHaveBeenCalledTimes(1);
  });
});

describe("TraceWaterfallPage 容器交互与路由登记", () => {
  test("从 URL hash ?traceId=... 自动反查、支持手工查询与一键复制诊断摘要", async () => {
    const payload = makeFullLookupResponse();
    mockFetchAuthenticatedJson.mockResolvedValueOnce(payload);

    const writeText = vi.fn().mockResolvedValue(undefined);
    Object.defineProperty(navigator, "clipboard", {
      value: { writeText },
      configurable: true,
    });

    window.location.hash = "#tab=traceWaterfall?traceId=tr_20261216_abcd1234";
    render(<TraceWaterfallPage />);

    await waitFor(() => expect(screen.getByTestId("trace-waterfall-result")).toBeInTheDocument());
    expect(mockFetchAuthenticatedJson).toHaveBeenCalledWith(
      adminSession,
      "/api/admin/trace/tr_20261216_abcd1234",
      expect.objectContaining({ method: "GET" }),
    );

    fireEvent.click(screen.getByRole("button", { name: /复制诊断摘要/ }));
    await waitFor(() => expect(writeText).toHaveBeenCalledTimes(1));
    expect(writeText.mock.calls[0]?.[0]).toContain("[Trace 诊断摘要] tr_20261216_abcd1234");
  });

  test("P2 #14: StrictMode 下带 traceId 深链首次挂载在 cleanup abort 后自动重查，不卡死在 loading", async () => {
    const payload = makeFullLookupResponse();
    const signals: Array<AbortSignal | undefined> = [];
    mockFetchAuthenticatedJson.mockImplementation(
      (_session: unknown, _url: string, init?: { signal?: AbortSignal }) => {
        signals.push(init?.signal);
        return new Promise((resolve, reject) => {
          const signal = init?.signal;
          const finish = () => {
            if (signal?.aborted) {
              reject(new DOMException("Aborted", "AbortError"));
            } else {
              resolve(payload);
            }
          };
          if (signal?.aborted) {
            finish();
            return;
          }
          signal?.addEventListener("abort", finish, { once: true });
          queueMicrotask(finish);
        });
      },
    );

    window.location.hash = "#tab=traceWaterfall?traceId=tr_20261216_abcd1234";
    render(
      <StrictMode>
        <TraceWaterfallPage />
      </StrictMode>,
    );

    await waitFor(() => expect(screen.getByTestId("trace-waterfall-result")).toBeInTheDocument());
    expect(screen.queryByTestId("trace-waterfall-loading")).toBeNull();
    expect(mockFetchAuthenticatedJson).toHaveBeenCalledTimes(2);
    expect(signals[0]?.aborted).toBe(true);
    expect(signals[1]?.aborted).toBe(false);
  });

  test("404 与非法 traceId 输入均给出可读提示，不发无效网络请求", async () => {
    mockFetchAuthenticatedJson.mockRejectedValueOnce(
      new ApiError({ status: 404, message: "trace not found" }),
    );
    window.location.hash = "#tab=traceWaterfall";
    render(<TraceWaterfallPage />);

    const input = screen.getByLabelText("Trace ID 输入框");
    fireEvent.change(input, { target: { value: "bad!" } });
    fireEvent.click(screen.getByRole("button", { name: "反查瀑布" }));
    expect(screen.getByText(/Trace ID 格式无效/)).toBeInTheDocument();
    expect(mockFetchAuthenticatedJson).not.toHaveBeenCalled();

    fireEvent.change(input, { target: { value: "tr_notfound_12345" } });
    fireEvent.click(screen.getByRole("button", { name: "反查瀑布" }));
    expect(await screen.findByText("未找到该 Trace 记录")).toBeInTheDocument();
  });

  test("routesMeta / router / registry 正确挂接 #tab=traceWaterfall 且归属审计与安全分组", () => {
    expect(adminTabKeys.has("traceWaterfall")).toBe(true);
    expect(parseAdminHash("#tab=traceWaterfall")).toEqual({ tab: "traceWaterfall", params: {} });
    expect(parseAdminHash("#tab=traceWaterfall&traceId=tr_20261216_abcd1234")).toEqual({
      tab: "traceWaterfall",
      params: { traceId: "tr_20261216_abcd1234" },
    });

    const meta = getAdminPageMeta("traceWaterfall");
    expect(meta.key).toBe("traceWaterfall");
    expect(meta.group).toBe("审计与安全");
    expect(meta.hubId).toBe("security-hub");

    const page = getAdminPage("traceWaterfall");
    expect(page.key).toBe("traceWaterfall");
    expect(page.Component).toBeTruthy();
  });
});
