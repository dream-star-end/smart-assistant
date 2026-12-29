import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import type { ReactNode } from "react";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { ToastProvider, TooltipProvider } from "../../../../components/ui";

// chart.js 动态 import 在 jsdom 无 canvas 上下文 —— stub 掉，避免异步噪声。
vi.mock("chart.js/auto", () => ({ default: class { destroy() {} } }));

function renderPage(node: ReactNode) {
  return render(
    <ToastProvider>
      <TooltipProvider>{node}</TooltipProvider>
    </ToastProvider>,
  );
}

const adminGet = vi.fn();
const adminText = vi.fn();
vi.mock("../../../lib/adminApi", async () => {
  const actual =
    await vi.importActual<typeof import("../../../lib/adminApi")>("../../../lib/adminApi");
  return {
    ...actual,
    adminGet: (...a: unknown[]) => adminGet(...a),
    adminText: (...a: unknown[]) => adminText(...a),
  };
});

import * as copilotLaunch from "../../../lib/adminCopilotLaunch";
import HealthPage from "../index";

const METRICS = [
  "# HELP gateway_http_requests_total total",
  'gateway_http_requests_total{status="200"} 100',
  'gateway_http_requests_total{status="500"} 5',
  'billing_debit_total{result="success"} 90',
  'billing_debit_total{result="insufficient"} 2',
  'claude_api_requests_total{status="success"} 80',
  "agent_containers_running 7",
  'anthropic_proxy_reject_total{reason="quota_exceeded"} 3',
  'account_pool_health{account_id="57",status="active"} 95',
  'anthropic_proxy_ttft_seconds_sum{model="opus"} 4',
  'anthropic_proxy_ttft_seconds_count{model="opus"} 2',
].join("\n");

// 真实嵌套形状（alerts.rules.firing / account_pool.active）—— 验证读的是嵌套字段。
const DIAGNOSTICS = {
  server: {
    version: { tag: "v5-test-abc", builtAt: "2026-07-10", commit: "deadbeef" },
    node: "v20",
    uptime_sec: 3600,
    now: "2026-07-10T00:00:00Z",
  },
  db: {
    pool_total: 20,
    pool_idle: 15,
    pool_waiting: 0,
    pg_version: "PostgreSQL 16.2 on x86_64",
  },
  alerts: {
    rules: { firing: 2, normal: 8, recent_firing: [] },
    outbox: { pending: 1, failed: 0, sent_24h: 30, oldest_pending_age_sec: 12 },
    events_24h_by_severity: { critical: 0, warning: 1, info: 4 },
  },
  account_pool: {
    total: 10,
    active: 8,
    cooldown: 1,
    disabled: 1,
    banned: 0,
    avg_health: 88,
    today_requests: 500,
    today_success_rate: 0.99,
  },
};

const OPS_OVERVIEW = {
  slo: {
    source: "durable",
    windows: {
      last_15m: { success: 12, failure: 1, affected_users: 1, latency_ms: { p50: 520, p95: 1400 } },
      last_1h: { success: 50, failure: 2, affected_users: 2, latency_ms: { p50: 600, p95: 1700 } },
      last_24h: { success: 425, failure: 8, affected_users: 5, latency_ms: { p50: 700, p95: 2100 } },
    },
  },
  current_actions: {
    firing_alerts: [{ rule_id: "ops.failed_units" }, { rule_id: "ops.mem" }],
    open_incidents: [{ id: "9", condition_key: "ops.mem", opened_at: "2026-08-01T00:00:00Z" }],
    stale_alerts: Array.from({ length: 6 }, (_, i) => ({ rule_id: `stale.${i}` })),
    recovered_alerts: Array.from({ length: 4 }, (_, i) => ({ rule_id: `recovered.${i}` })),
  },
};

beforeEach(() => {
  adminGet.mockReset();
  adminText.mockReset();
  adminText.mockResolvedValue(METRICS);
  adminGet.mockImplementation((path: string) => {
    if (path === "/diagnostics") return Promise.resolve(DIAGNOSTICS);
    if (path === "/ops-overview") return Promise.resolve(OPS_OVERVIEW);
    return Promise.resolve(null);
  });
});
afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

describe("HealthPage", () => {
  test("首屏清爽白话三大模块 + 请运维专家诊断；展开高级明细后呈现底层 Prometheus 指标与账号池表", async () => {
    const launchSpy = vi.spyOn(copilotLaunch, "launchAdminOpsExpert").mockImplementation(() => {});
    renderPage(<HealthPage />);

    // 页头与导航统一标题 + 运维专家按钮
    expect(await screen.findByText("服务健康（SLO）")).toBeTruthy();
    expect(
      screen.getByText("实时汇总对话成功率、响应速度与核心底座状态 · 每 30 秒自动更新"),
    ).toBeTruthy();
    const diagBtn = screen.getByRole("button", { name: "请运维专家诊断" });
    fireEvent.click(diagBtn);
    expect(launchSpy).toHaveBeenCalledTimes(1);

    // 首屏默认收起底层 Prometheus 计数器与「查看原始 metrics」
    expect(screen.queryByText("HTTP 请求（自本进程启动）")).toBeNull();
    expect(screen.queryByRole("button", { name: "查看原始 metrics" })).toBeNull();

    // 展开高级折叠区后，既有进程指标、账号池健康表与原始 metrics/JSON 100% 完整可见
    fireEvent.click(screen.getByRole("button", { name: /底层工程指标与 Prometheus 诊断明细/ }));
    expect(await screen.findByText("105")).toBeTruthy();
    expect(screen.getByText("HTTP 请求（自本进程启动）")).toBeTruthy();
    expect(screen.getByText("计费成功（自本进程启动）")).toBeTruthy();
    expect(screen.getByText("Claude 调用成功（自本进程启动）")).toBeTruthy();
    expect(screen.getByText("57")).toBeTruthy();
    expect(screen.getByRole("button", { name: "查看原始 metrics" })).toBeTruthy();
    expect(screen.getByText("查看原始 diagnostics JSON")).toBeTruthy();

    expect(adminText).toHaveBeenCalledWith("/metrics");
    expect(adminGet).toHaveBeenCalledWith("/diagnostics");
    expect(adminGet).toHaveBeenCalledWith("/ops-overview");
  });

  test("核心底座健康快照读真实嵌套形状：版本 tag / firing / active", async () => {
    renderPage(<HealthPage />);
    expect(await screen.findByText("核心底座健康快照")).toBeTruthy();
    expect(await screen.findByText("v5-test-abc")).toBeTruthy();
    expect(screen.getByText("2 触发中")).toBeTruthy();
    expect(screen.getByText("8 / 10 可用")).toBeTruthy();
  });

  test("展示用户对话体验（15m/1h/24h）与当前待处理行动深链", async () => {
    renderPage(<HealthPage />);
    expect(
      await screen.findByText("用户对话体验（最近 15 分钟 / 1 小时 / 24 小时）"),
    ).toBeTruthy();
    expect(await screen.findByText("最近 15 分钟")).toBeTruthy();
    expect(screen.getByText("425 成功")).toBeTruthy();
    expect(screen.getByText(/延迟 p50 700 ms · p95 2,100 ms/)).toBeTruthy();
    // 副文说明只在标题区出现一次，不再在三列内重复
    expect(screen.getAllByText(/常规响应（p50） \/ 慢请求线（p95）/).length).toBe(1);
    expect(screen.getByText("2 条触发中").closest("a")?.getAttribute("href")).toBe("#tab=alerts");
    expect(screen.getByText("1 项处理中").closest("a")?.getAttribute("href")).toBe("#tab=selfheal");
  });

  test("SLO 不可用时诚实展示，不拿 counter 冒充历史窗口", async () => {
    adminGet.mockImplementation((path: string) => {
      if (path === "/diagnostics") return Promise.resolve(DIAGNOSTICS);
      if (path === "/ops-overview") return Promise.reject(new Error("not ready"));
      return Promise.resolve(null);
    });
    renderPage(<HealthPage />);
    expect(await screen.findByText(/时间窗口 SLO 暂不可用/)).toBeTruthy();
    expect(screen.getByText(/不会用进程累计 counter 伪装历史数据/)).toBeTruthy();
  });

  test("diagnostics 失败不致命：首屏给出温和提示，展开明细仍渲染进程 KPI", async () => {
    adminGet.mockImplementation(() => Promise.reject(new Error("boom")));
    renderPage(<HealthPage />);
    expect(await screen.findByText(/diagnostics 加载失败/)).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: /底层工程指标与 Prometheus 诊断明细/ }));
    expect(await screen.findByText("105")).toBeTruthy();
  });
});
