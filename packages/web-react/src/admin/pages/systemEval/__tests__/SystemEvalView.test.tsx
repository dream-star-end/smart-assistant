import "@testing-library/jest-dom/vitest";
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { ApiError } from "../../../../lib/api/http";
import {
  buildSystemEvalOverviewUrl,
  getSystemEvalOverview,
  type SystemEvalMetricRow,
  type SystemEvalOverviewResponse,
} from "../../../../lib/api/systemEvalApi";
import { adminSession } from "../../../auth";
import { getAdminPage } from "../../../registry";
import { parseAdminHash } from "../../../router";
import { adminTabKeys, getAdminPageMeta } from "../../../routesMeta";
import { SystemEvalView } from "../SystemEvalView";
import SystemEvalPage, { exportSystemEvalJson } from "../index";

const { mockFetchAuthenticatedJson } = vi.hoisted(() => ({
  mockFetchAuthenticatedJson: vi.fn(),
}));

vi.mock("../../../../lib/api/http", async () => {
  const actual = await vi.importActual<typeof import("../../../../lib/api/http")>(
    "../../../../lib/api/http",
  );
  return {
    ...actual,
    fetchAuthenticatedJson: (...args: unknown[]) => mockFetchAuthenticatedJson(...args),
  };
});

function makeTwelveGoldenMetrics(): SystemEvalMetricRow[] {
  return [
    {
      id: "os_perf.shell_gzip_kib",
      category: "os_perf",
      name: "首屏 Shell Gzip 体积",
      unit: "KiB",
      governanceTier: "hard_gate",
      direction: "lower_is_better",
      baselineStatus: "measured",
      baselineValue: 126.4,
      currentValue: 124.2,
      deltaPct: -1.7,
      sampleCount: 18,
      targetLabel: "≤ 130 KiB",
      remediation: "检查 index.html 静态闭包是否误入重依赖",
      status: "ok",
    },
    {
      id: "os_perf.trace_p95_ms",
      category: "os_perf",
      name: "oc-trace P95 耗时",
      unit: "ms",
      governanceTier: "trend_guardrail",
      direction: "lower_is_better",
      baselineStatus: "measured",
      baselineValue: 55700,
      currentValue: 1820,
      deltaPct: -96.7,
      sampleCount: 42,
      targetLabel: "≤ 3,000 ms",
      remediation: "检查原始行预筛与时间窗裁剪是否回退",
      status: "ok",
    },
    {
      id: "extensibility.unregistered_limits",
      category: "extensibility",
      name: "未登记硬上限数量",
      unit: "处",
      governanceTier: "hard_gate",
      direction: "lower_is_better",
      baselineStatus: "measured",
      baselineValue: 14,
      currentValue: 16,
      deltaPct: 14.3,
      sampleCount: 1,
      targetLabel: "只降不升 (≤ 14)",
      remediation: "迁入 packages/kernel LimitRegistry 并补全 rationale",
      status: "breach",
    },
    {
      id: "safety.explicit_model_parity",
      category: "safety",
      name: "主脑显式模型一致率",
      unit: "%",
      governanceTier: "hard_gate",
      direction: "exact_target",
      baselineStatus: "measured",
      baselineValue: 100,
      currentValue: 100,
      deltaPct: 0,
      sampleCount: 310,
      targetLabel: "100%",
      remediation: "严禁静默降级或替换主脑显式指定模型",
      status: "ok",
    },
    {
      id: "reliability.auto_recovery_rate",
      category: "reliability",
      name: "异常自动恢复率",
      unit: "%",
      governanceTier: "trend_guardrail",
      direction: "higher_is_better",
      baselineStatus: "measured",
      baselineValue: 96.2,
      currentValue: 91.5,
      deltaPct: -4.9,
      sampleCount: 128,
      targetLabel: "≥ 95%",
      remediation: "核查断连重放与 leftover journal 续接路径",
      status: "warn",
    },
    {
      id: "reliability.blank_viewport_count",
      category: "reliability",
      name: "空白视口事故数",
      unit: "次",
      governanceTier: "hard_gate",
      direction: "lower_is_better",
      baselineStatus: "measured",
      baselineValue: 0,
      currentValue: 0,
      deltaPct: 0,
      sampleCount: 310,
      targetLabel: "0 次",
      remediation: "检查会话渲染错误边界与窗口恢复",
      status: "ok",
    },
    {
      id: "observability.trace_linked_pct",
      category: "observability",
      name: "Trace 端到端贯通率",
      unit: "%",
      governanceTier: "trend_guardrail",
      direction: "higher_is_better",
      baselineStatus: "measured",
      baselineValue: 94.0,
      currentValue: 98.4,
      deltaPct: 4.7,
      sampleCount: 310,
      targetLabel: "≥ 95%",
      remediation: "核对网关到容器链路的 trace_id 透传",
      status: "ok",
    },
    {
      id: "observability.unknown_error_pct",
      category: "observability",
      name: "未分类错误占比",
      unit: "%",
      governanceTier: "trend_guardrail",
      direction: "lower_is_better",
      baselineStatus: "measured",
      baselineValue: 3.1,
      currentValue: 1.2,
      deltaPct: -61.3,
      sampleCount: 84,
      targetLabel: "≤ 2%",
      remediation: "补充 error code 分类映射，减少 other 兜底",
      status: "ok",
    },
    {
      id: "dev_velocity.governance_fast_sec",
      category: "dev_velocity",
      name: "快速治理门耗时",
      unit: "s",
      governanceTier: "pure_telemetry",
      direction: "lower_is_better",
      baselineStatus: "measured",
      baselineValue: 22.5,
      currentValue: 19.8,
      deltaPct: -12.0,
      sampleCount: 25,
      targetLabel: "≤ 30 s",
      remediation: "分析慢门并保持增量缓存命中",
      status: "ok",
    },
    {
      id: "os_perf.sandbox_cold_start_ms",
      category: "os_perf",
      name: "沙箱冷启动 P95",
      unit: "ms",
      governanceTier: "pure_telemetry",
      direction: "lower_is_better",
      baselineStatus: "B0_pending",
      baselineValue: null,
      currentValue: null,
      deltaPct: null,
      sampleCount: 0,
      targetLabel: "≤ 800 ms",
      remediation: "等待 Wave 0 埋点上线后自动采集 B0 基线",
      status: "pending",
    },
    {
      id: "rsi.incident_to_eval_coverage",
      category: "rsi",
      name: "事故转评测覆盖率",
      unit: "%",
      governanceTier: "pure_telemetry",
      direction: "higher_is_better",
      baselineStatus: "B0_pending",
      baselineValue: null,
      currentValue: 40,
      deltaPct: null,
      sampleCount: 5,
      targetLabel: "≥ 80%",
      remediation: "将线上故障沉淀为离线回归评测集",
      status: "pending",
    },
    {
      id: "extensibility.ocp_protocol_pass",
      category: "extensibility",
      name: "OCP 协议合规率",
      unit: "%",
      governanceTier: "hard_gate",
      direction: "exact_target",
      baselineStatus: "measured",
      baselineValue: 100,
      currentValue: 100,
      deltaPct: 0,
      sampleCount: 12,
      targetLabel: "100%",
      remediation: "运行 check-ocp-protocol 修复不合规契约",
      status: "ok",
    },
  ];
}

function makeOverview(
  over: Partial<SystemEvalOverviewResponse> = {},
): SystemEvalOverviewResponse {
  return {
    schemaVersion: 1,
    generatedAt: "2026-12-16T08:00:00.000Z",
    windowDays: 7,
    baselineManifest: {
      commitSha: "cc111a8e27f91a002b",
      capturedAt: "2026-12-15T12:00:00.000Z",
      registryVersion: "v6.2-w0",
      metricCount: 12,
    },
    summary: {
      measuredCount: 10,
      b0PendingCount: 2,
      warnCount: 1,
      breachCount: 1,
      turnCountWindow: 1420,
      autoRecoveryRatePct: 91.5,
      otherReasonCount: 7,
      blankViewportCount: 2,
      wsDetachedAbandonedCount: 5,
    },
    metrics: makeTwelveGoldenMetrics(),
    gateHealth: {
      totalHardLimitsBaseline: 48,
      gateRulesCount: 18,
      hardGateCount: 6,
      trendGuardrailCount: 7,
      pureTelemetryCount: 5,
      sunsetRuleDays: 90,
    },
    limitHitsTop: [
      {
        limitId: "chat.outbound_batch_max",
        category: "ws_bridge",
        hits: 84,
        actionTaken: "backpressure",
        lastHitAt: "2026-12-16T07:50:00.000Z",
      },
      {
        limitId: "tool.output_inline_bytes",
        category: "sandbox",
        hits: 31,
        actionTaken: "artifact_ref",
        lastHitAt: "2026-12-16T06:20:00.000Z",
      },
    ],
    dataHealth: {
      traceLinkedPct: 98.4,
      unknownErrorPct: 1.2,
      explicitModelVerifiedPct: 100.0,
      notes: ["B0 基线锚定于 cc111a8e2，2 项新指标等待采样窗口累计。"],
    },
    ...over,
  };
}

beforeEach(() => {
  vi.clearAllMocks();
});

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

describe("systemEvalApi 契约与唯一认证通道", () => {
  test("buildSystemEvalOverviewUrl 规范化 windowDays 为 7 或 30", () => {
    expect(buildSystemEvalOverviewUrl(7)).toBe("/api/admin/system-eval/overview?windowDays=7");
    expect(buildSystemEvalOverviewUrl(30)).toBe("/api/admin/system-eval/overview?windowDays=30");
    expect(buildSystemEvalOverviewUrl(15 as 7)).toBe("/api/admin/system-eval/overview?windowDays=7");
  });

  test("getSystemEvalOverview 走 http.ts 唯一 fetchAuthenticatedJson 并透传 signal", async () => {
    const expected = makeOverview({ windowDays: 30 });
    mockFetchAuthenticatedJson.mockResolvedValueOnce(expected);
    const controller = new AbortController();

    const result = await getSystemEvalOverview(adminSession, {
      windowDays: 30,
      signal: controller.signal,
    });

    expect(result).toBe(expected);
    expect(mockFetchAuthenticatedJson).toHaveBeenCalledTimes(1);
    expect(mockFetchAuthenticatedJson).toHaveBeenCalledWith(
      adminSession,
      "/api/admin/system-eval/overview?windowDays=30",
      { method: "GET", signal: controller.signal },
    );
  });
});

describe("SystemEvalView 纯展示视图（4 块固定只读布局）", () => {
  test("完整渲染 4 块视图：12 黄金指标 Scorecard、门禁健康、limit.hit 热力榜与埋点健康", () => {
    const overview = makeOverview();
    render(
      <SystemEvalView
        data={overview}
        windowDays={7}
        loading={false}
        refreshing={false}
        error={null}
        onWindowDaysChange={vi.fn()}
        onRefresh={vi.fn()}
        onExportJson={vi.fn()}
      />,
    );

    // 顶部清单元数据
    const manifest = screen.getByTestId("system-eval-manifest");
    expect(within(manifest).getByText("cc111a8e27")).toBeInTheDocument();
    expect(within(manifest).getByText("v6.2-w0")).toBeInTheDocument();
    expect(within(manifest).getByText("12 项")).toBeInTheDocument();

    // 块 1: 版本前后对比 Scorecard
    const scorecard = screen.getByTestId("system-eval-scorecard");
    expect(within(scorecard).getByText("版本前后对比 Scorecard")).toBeInTheDocument();
    expect(within(scorecard).getByText("首屏 Shell Gzip 体积")).toBeInTheDocument();
    expect(within(scorecard).getByText("沙箱冷启动 P95")).toBeInTheDocument();
    expect(within(scorecard).getByText("未登记硬上限数量")).toBeInTheDocument();
    expect(within(scorecard).getAllByText("B0 待采").length).toBeGreaterThanOrEqual(2);
    expect(within(scorecard).getAllByText("Hard Gate").length).toBeGreaterThanOrEqual(1);
    expect(within(scorecard).getAllByText("Trend Guardrail").length).toBeGreaterThanOrEqual(1);
    expect(within(scorecard).getAllByText("Pure Telemetry").length).toBeGreaterThanOrEqual(1);
    expect(within(scorecard).getByText("n=18")).toBeInTheDocument();
    expect(within(scorecard).getByText("≤ 130 KiB")).toBeInTheDocument();
    expect(
      within(scorecard).getByText("迁入 packages/kernel LimitRegistry 并补全 rationale"),
    ).toBeInTheDocument();
    expect(within(scorecard).getByText("-96.7%")).toBeInTheDocument();
    expect(within(scorecard).getByText("+14.3%")).toBeInTheDocument();

    // 块 2: 门禁健康与豁免债
    const gateHealth = screen.getByTestId("system-eval-gate-health");
    expect(within(gateHealth).getByText("门禁健康与豁免债")).toBeInTheDocument();
    expect(within(gateHealth).getByText("规则总数 18")).toBeInTheDocument();
    expect(within(gateHealth).getByText("48")).toBeInTheDocument();
    expect(within(gateHealth).getByText("90 天")).toBeInTheDocument();
    expect(within(gateHealth).getByText(/90 天死门淘汰说明/)).toBeInTheDocument();

    // 块 3: 性能与 limit.hit 上限撞墙热力榜
    const limitHits = screen.getByTestId("system-eval-limit-hits");
    expect(within(limitHits).getByText("性能与 limit.hit 上限撞墙热力榜")).toBeInTheDocument();
    expect(within(limitHits).getByText("近窗空白视口数")).toBeInTheDocument();
    expect(within(limitHits).getByText("WS 断连放弃数")).toBeInTheDocument();
    expect(within(limitHits).getByText("91.5%")).toBeInTheDocument();
    expect(within(limitHits).getByText("chat.outbound_batch_max")).toBeInTheDocument();
    expect(within(limitHits).getByText("backpressure")).toBeInTheDocument();
    expect(within(limitHits).getByText("tool.output_inline_bytes")).toBeInTheDocument();
    expect(within(limitHits).getByText("artifact_ref")).toBeInTheDocument();

    // 块 4: 埋点数据健康
    const dataHealth = screen.getByTestId("system-eval-data-health");
    expect(within(dataHealth).getByText("埋点数据健康")).toBeInTheDocument();
    expect(within(dataHealth).getByText("98.4%")).toBeInTheDocument();
    expect(within(dataHealth).getByText("1.2%")).toBeInTheDocument();
    expect(within(dataHealth).getByText("100.0%")).toBeInTheDocument();
    expect(
      within(dataHealth).getByText("B0 基线锚定于 cc111a8e2，2 项新指标等待采样窗口累计。"),
    ).toBeInTheDocument();
  });

  test("加载态、空撞墙榜与空指标百分比均平滑兜底", () => {
    const { rerender } = render(
      <SystemEvalView
        data={null}
        windowDays={7}
        loading={true}
        refreshing={false}
        error={null}
        onWindowDaysChange={vi.fn()}
        onRefresh={vi.fn()}
        onExportJson={vi.fn()}
      />,
    );

    expect(screen.getByTestId("system-eval-loading")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: /导出 JSON/ })).toBeDisabled();

    rerender(
      <SystemEvalView
        data={makeOverview({
          summary: {
            measuredCount: 0,
            b0PendingCount: 12,
            warnCount: 0,
            breachCount: 0,
            turnCountWindow: 0,
            autoRecoveryRatePct: null,
            otherReasonCount: 0,
            blankViewportCount: 0,
            wsDetachedAbandonedCount: 0,
          },
          gateHealth: {
            totalHardLimitsBaseline: null,
            gateRulesCount: 0,
            hardGateCount: 0,
            trendGuardrailCount: 0,
            pureTelemetryCount: 0,
            sunsetRuleDays: 90,
          },
          limitHitsTop: [],
          dataHealth: {
            traceLinkedPct: null,
            unknownErrorPct: null,
            explicitModelVerifiedPct: null,
            notes: [],
          },
        })}
        windowDays={30}
        loading={false}
        refreshing={false}
        error={null}
        onWindowDaysChange={vi.fn()}
        onRefresh={vi.fn()}
        onExportJson={vi.fn()}
      />,
    );

    expect(screen.getByText("待建基线")).toBeInTheDocument();
    expect(screen.getByText("近窗内暂无 limit.hit 上限撞墙记录")).toBeInTheDocument();
    const dataHealth = screen.getByTestId("system-eval-data-health");
    expect(within(dataHealth).getAllByText("待采集").length).toBeGreaterThanOrEqual(3);
  });
});

describe("SystemEvalPage 容器交互（7d/30d 切换、刷新、竞态保护与 JSON 导出）", () => {
  test("默认拉取 7 天窗口；切至 30 天与点击刷新触发正确请求；导出 JSON 触发下载", async () => {
    const overview7 = makeOverview({ windowDays: 7 });
    const overview30 = makeOverview({
      windowDays: 30,
      summary: { ...overview7.summary, turnCountWindow: 6280 },
    });
    mockFetchAuthenticatedJson
      .mockResolvedValueOnce(overview7)
      .mockResolvedValueOnce(overview30)
      .mockResolvedValueOnce(overview30);

    const createObjectUrl = vi.fn(() => "blob:system-eval-test");
    const revokeObjectUrl = vi.fn();
    vi.stubGlobal("URL", {
      ...URL,
      createObjectURL: createObjectUrl,
      revokeObjectURL: revokeObjectUrl,
    });
    const clickSpy = vi.spyOn(HTMLAnchorElement.prototype, "click").mockImplementation(() => {});

    render(<SystemEvalPage />);

    await waitFor(() => expect(screen.getByText("1,420")).toBeInTheDocument());
    expect(mockFetchAuthenticatedJson).toHaveBeenNthCalledWith(
      1,
      adminSession,
      "/api/admin/system-eval/overview?windowDays=7",
      expect.objectContaining({ method: "GET" }),
    );

    // 切换 30 天窗口
    fireEvent.click(screen.getByRole("radio", { name: "近 30 天" }));
    await waitFor(() => expect(screen.getByText("6,280")).toBeInTheDocument());
    expect(mockFetchAuthenticatedJson).toHaveBeenNthCalledWith(
      2,
      adminSession,
      "/api/admin/system-eval/overview?windowDays=30",
      expect.objectContaining({ method: "GET" }),
    );

    // 刷新当前 30 天窗口
    fireEvent.click(screen.getByRole("button", { name: "刷新" }));
    await waitFor(() => expect(mockFetchAuthenticatedJson).toHaveBeenCalledTimes(3));
    expect(mockFetchAuthenticatedJson).toHaveBeenNthCalledWith(
      3,
      adminSession,
      "/api/admin/system-eval/overview?windowDays=30",
      expect.objectContaining({ method: "GET" }),
    );

    // 导出 JSON
    fireEvent.click(screen.getByRole("button", { name: "导出 JSON" }));
    expect(createObjectUrl).toHaveBeenCalledTimes(1);
    expect(clickSpy).toHaveBeenCalledTimes(1);
    expect(revokeObjectUrl).toHaveBeenCalledWith("blob:system-eval-test");

    const fileName = exportSystemEvalJson(overview30);
    expect(fileName).toMatch(/^system-eval-30d-.*\.json$/);
    vi.unstubAllGlobals();
  });

  test("接口报错展示可读告警，点击重试加载可恢复", async () => {
    mockFetchAuthenticatedJson
      .mockRejectedValueOnce(new ApiError({ status: 503, message: "评估服务暂不可用" }))
      .mockResolvedValueOnce(makeOverview());

    render(<SystemEvalPage />);

    expect(await screen.findByText("评估服务暂不可用")).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "重试加载" }));
    await waitFor(() => expect(screen.getByText("版本前后对比 Scorecard")).toBeInTheDocument());
  });

  test("快速切换时间窗时，晚到的旧 30d 响应不会覆盖已完成的 7d 数据", async () => {
    const initial7 = makeOverview({ windowDays: 7 });
    const slow30Data = makeOverview({
      windowDays: 30,
      summary: { ...initial7.summary, turnCountWindow: 9999 },
    });
    const fresh7Data = makeOverview({
      windowDays: 7,
      summary: { ...initial7.summary, turnCountWindow: 2026 },
    });

    let resolveSlow30!: (v: SystemEvalOverviewResponse) => void;
    mockFetchAuthenticatedJson
      .mockResolvedValueOnce(initial7)
      .mockReturnValueOnce(
        new Promise<SystemEvalOverviewResponse>((resolve) => {
          resolveSlow30 = resolve;
        }),
      )
      .mockResolvedValueOnce(fresh7Data);

    render(<SystemEvalPage />);
    await waitFor(() => expect(screen.getByText("1,420")).toBeInTheDocument());

    // 先切至 30d（挂起慢请求），紧接着切回 7d（立即返回 2,026）
    fireEvent.click(screen.getByRole("radio", { name: "近 30 天" }));
    fireEvent.click(screen.getByRole("radio", { name: "近 7 天" }));
    await waitFor(() => expect(screen.getByText("2,026")).toBeInTheDocument());

    // 慢 30d 晚到，不得覆盖当前 7d（2,026）
    resolveSlow30(slow30Data);
    await Promise.resolve();
    expect(screen.getByText("2,026")).toBeInTheDocument();
    expect(screen.queryByText("9,999")).not.toBeInTheDocument();
  });
});

describe("Admin 路由登记与懒加载隔离", () => {
  test("routesMeta / router / registry 正确挂接 #tab=systemEval 且归属审计与安全分组", () => {
    expect(adminTabKeys.has("systemEval")).toBe(true);
    expect(parseAdminHash("#tab=systemEval")).toEqual({ tab: "systemEval", params: {} });

    const meta = getAdminPageMeta("systemEval");
    expect(meta.key).toBe("systemEval");
    expect(meta.group).toBe("审计与安全");
    expect(meta.hubId).toBe("security-hub");

    const page = getAdminPage("systemEval");
    expect(page.key).toBe("systemEval");
    expect(page.Component).toBeTruthy();
  });
});
