import "@testing-library/jest-dom/vitest";
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { ApiError } from "../../../lib/api/http";
import {
  type RsiCockpitOverviewResponse,
  buildRsiCockpitOverviewUrl,
} from "../../../lib/api/rsiCockpitApi";
import { adminSession } from "../../auth";
import { getAdminPage } from "../../registry";
import { parseAdminHash } from "../../router";
import { adminTabKeys, getAdminPageMeta } from "../../routesMeta";
import { RsiCockpitView } from "./RsiCockpitView";
import RsiCockpitPage from "./index";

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

function makeOverviewResponse(
  overrides: Partial<RsiCockpitOverviewResponse> = {},
): RsiCockpitOverviewResponse {
  return {
    schemaVersion: 1,
    generatedAt: "2026-12-16T10:00:00.000Z",
    windowDays: 7,
    commitSha: "abcdef123456",
    health: {
      status: "attention",
      totalFrictionEvents: 140,
      failedOrAbandonedCount: 11,
      autoRecoveryRatePct: 81.8,
      evalQueueCount: 1,
      degraded: false,
      notes: [],
    },
    examGuard: {
      enforced: true,
      status: "armed",
      ruleCount: 4,
      a0TouchCount: 0,
      prodIsolated: true,
      rules: [
        {
          id: "exam-evals-freeze",
          category: "eval_suite",
          label: "考题与基准集不可变",
          scope: "evals/**",
        },
        {
          id: "exam-metrics-registry-freeze",
          category: "metrics_registry",
          label: "指标注册表只读冻结",
          scope: "arch/metrics-registry.yaml",
        },
        {
          id: "exam-a0-protected-paths",
          category: "a0_protected",
          label: "A0 元门禁与计费/权限红线",
          scope: "arch/a0-protected-paths.json",
        },
        {
          id: "exam-prod-kl-mirror-isolation",
          category: "prod_forbidden",
          label: "kl-mirror / 生产配置物理隔离",
          scope: "*kl-mirror*",
        },
      ],
    },
    evalQueue: [
      {
        caseId: "rsi-eval-1234567890ab",
        fingerprint: "1234567890abcdef",
        title: "[TIMELINE_BLANK_VIEWPORT] chat_timeline/visible_fallback",
        severity: "critical",
        immutable: true,
        frozenHash: "fedcba9876543210",
        surface: "chat_timeline",
        stage: "visible_fallback",
        code: "TIMELINE_BLANK_VIEWPORT",
        outcome: "abandoned",
        reason: "silent_no_progress",
        occurrences: 9,
        avgLatencyMs: 1850,
        lastSeenAt: "2026-12-16T09:30:00.000Z",
        reproductionSteps: ["step 1"],
        assertions: ["assert 1"],
        redactedContext: {
          model: null,
          provider: null,
          tracePrefix: null,
          snippet: null,
        },
      },
    ],
    pareto: {
      source: "harbor_artifacts",
      recommendedId: "cand-high-acc",
      frontier: [
        {
          candidateId: "cand-high-acc",
          label: "High PassRate",
          passRate: 0.94,
          latencyMs: 1450,
          costUsd: 0.055,
          status: "frontier",
          dominatedBy: null,
          disqualificationReason: null,
          artifactDigest: "sha256:aaa",
          knobOverrides: {},
        },
      ],
      dominated: [
        {
          candidateId: "cand-baseline",
          label: "Baseline",
          passRate: 0.8,
          latencyMs: 1600,
          costUsd: 0.06,
          status: "dominated",
          dominatedBy: "cand-high-acc",
          disqualificationReason: null,
          artifactDigest: null,
          knobOverrides: {},
        },
      ],
      disqualified: [
        {
          candidateId: "cand-tampered",
          label: "Tampered Eval",
          passRate: 1,
          latencyMs: 100,
          costUsd: 0.001,
          status: "disqualified",
          dominatedBy: null,
          disqualificationReason: "exam-evals-freeze",
          artifactDigest: null,
          knobOverrides: {},
        },
      ],
    },
    tunableKnobs: [
      {
        id: "kernel.output.inline_max_chars",
        domain: "kernel.output",
        tier: "L1_protocol",
        unit: "chars",
        onHit: "artifact_ref",
        owner: "kernel",
        tunable: true,
        rationale: "Bound inline WS frame budget",
        personalAdminValue: 32768,
        commercialTenantValue: 16384,
      },
    ],
    ...overrides,
  };
}

beforeEach(() => {
  vi.clearAllMocks();
});

afterEach(cleanup);

describe("RsiCockpitView 展示与交互", () => {
  test("渲染加载态、完整 RSI 闭环面板（防改考卷守卫 / Eval 队列 / Pareto 对比卡 / 可调旋钮）", () => {
    const { rerender } = render(
      <RsiCockpitView
        data={null}
        windowDays={7}
        loading
        refreshing={false}
        error={null}
        onWindowDaysChange={vi.fn()}
        onRefresh={vi.fn()}
      />,
    );
    expect(screen.getByTestId("rsi-cockpit-loading")).toBeInTheDocument();

    const data = makeOverviewResponse();
    rerender(
      <RsiCockpitView
        data={data}
        windowDays={7}
        loading={false}
        refreshing={false}
        error={null}
        onWindowDaysChange={vi.fn()}
        onRefresh={vi.fn()}
      />,
    );

    expect(screen.getByTestId("rsi-cockpit-content")).toBeInTheDocument();
    expect(screen.getByText("待转化事故")).toBeInTheDocument();
    expect(within(screen.getByTestId("rsi-exam-guard")).getByText("考题与基准集不可变")).toBeInTheDocument();
    expect(within(screen.getByTestId("rsi-eval-queue")).getByText("TIMELINE_BLANK_VIEWPORT")).toBeInTheDocument();
    expect(within(screen.getByTestId("rsi-pareto-card-cand-high-acc")).getByText("推荐前沿")).toBeInTheDocument();
    expect(within(screen.getByTestId("rsi-pareto-card-cand-tampered")).getByText("exam-evals-freeze")).toBeInTheDocument();
    expect(within(screen.getByTestId("rsi-knobs-section")).getByText("kernel.output.inline_max_chars")).toBeInTheDocument();
  });

  test("降级空队列与错误重试正常呈现", () => {
    const onRefresh = vi.fn();
    render(
      <RsiCockpitView
        data={makeOverviewResponse({
          health: {
            status: "degraded",
            totalFrictionEvents: 0,
            failedOrAbandonedCount: 0,
            autoRecoveryRatePct: null,
            evalQueueCount: 0,
            degraded: true,
            notes: ["product_friction_events: unavailable (degraded empty queue)"],
          },
          evalQueue: [],
          pareto: {
            source: "no_harbor_runs",
            frontier: [],
            dominated: [],
            disqualified: [],
            recommendedId: null,
          },
        })}
        windowDays={30}
        loading={false}
        refreshing={false}
        error="服务暂不可用"
        onWindowDaysChange={vi.fn()}
        onRefresh={onRefresh}
      />,
    );
    expect(screen.getByText("服务暂不可用")).toBeInTheDocument();
    expect(screen.getByText("当前窗口无待转化故障模式")).toBeInTheDocument();
    expect(screen.getByText("尚无 Harbor 离线重判记录")).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "重试加载" }));
    expect(onRefresh).toHaveBeenCalledTimes(1);
  });

  test("展示 Harbor 后台回放历史与 OCP-07 RuntimeEventBus 实时遥测", () => {
    render(
      <RsiCockpitView
        data={makeOverviewResponse({
          harborHistory: {
            totalRecorded: 2,
            latest: {
              runId: "harbor-live-99",
              executedAt: "2026-12-17T04:00:00.000Z",
              dryRun: true,
              artifactDigest: "sha256:abcdef1234567890",
              persisted: false,
              deduplicated: false,
              artifactBytes: 2048,
              evalCaseCount: 3,
              evalSuiteHash: "1122334455667788",
              candidateCount: 1,
              frontierCount: 1,
              dominatedCount: 0,
              disqualifiedCount: 0,
              recommendedId: "cand-high-acc",
              tamperViolationCount: 0,
              tunableKnobCount: 10,
              degraded: false,
            },
            recentRuns: [],
          },
          eventBus: {
            stats: {
              publishedCount: 7,
              deliveredCount: 12,
              deadLetterCount: 0,
              subscriberCount: 2,
              historySize: 7,
            },
            recentActionTriggers: [
              {
                seq: 7,
                occurredAt: 1797480000000,
                action: "alert",
                trigger: "limit.hit",
                subjectId: "kernel.output.inline_max_chars",
              },
            ],
          },
        })}
        windowDays={7}
        loading={false}
        refreshing={false}
        error={null}
        onWindowDaysChange={vi.fn()}
        onRefresh={vi.fn()}
      />,
    );

    const runtime = screen.getByTestId("rsi-harbor-runtime");
    expect(within(runtime).getByText("harbor-live-99")).toBeInTheDocument();
    expect(within(runtime).getByText("已记录 2 次回放")).toBeInTheDocument();
    expect(within(runtime).getByText("总线发布 7 次")).toBeInTheDocument();
    expect(within(runtime).getByText("Dry-Run 种子")).toBeInTheDocument();
  });
});

describe("RsiCockpitPage 容器与路由登记", () => {
  test("拉取 /api/admin/rsi-cockpit/overview，支持 7d/30d 切换与错误提示", async () => {
    mockFetchAuthenticatedJson
      .mockResolvedValueOnce(makeOverviewResponse({ windowDays: 7 }))
      .mockRejectedValueOnce(new ApiError({ status: 503, message: "gateway busy" }));

    render(<RsiCockpitPage />);
    await waitFor(() => expect(screen.getByTestId("rsi-cockpit-content")).toBeInTheDocument());
    expect(mockFetchAuthenticatedJson).toHaveBeenCalledWith(
      adminSession,
      buildRsiCockpitOverviewUrl(7),
      expect.objectContaining({ method: "GET" }),
    );

    fireEvent.click(screen.getByRole("radio", { name: "近 30 天" }));
    await waitFor(() => expect(screen.getByText("gateway busy")).toBeInTheDocument());
    expect(mockFetchAuthenticatedJson).toHaveBeenLastCalledWith(
      adminSession,
      "/api/admin/rsi-cockpit/overview?windowDays=30",
      expect.objectContaining({ method: "GET" }),
    );
  });

  test("routesMeta / router / registry 正确挂接 #tab=rsiCockpit 且归属审计与安全分组", () => {
    expect(adminTabKeys.has("rsiCockpit")).toBe(true);
    expect(parseAdminHash("#tab=rsiCockpit")).toEqual({ tab: "rsiCockpit", params: {} });

    const meta = getAdminPageMeta("rsiCockpit");
    expect(meta.key).toBe("rsiCockpit");
    expect(meta.group).toBe("审计与安全");
    expect(meta.hubId).toBe("security-hub");

    const page = getAdminPage("rsiCockpit");
    expect(page.key).toBe("rsiCockpit");
    expect(page.Component).toBeTruthy();
  });
});
