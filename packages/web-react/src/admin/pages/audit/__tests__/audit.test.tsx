import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import type { ReactNode } from "react";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { ToastProvider, TooltipProvider } from "../../../../components/ui";

const adminGet = vi.fn();
vi.mock("../../../lib/adminApi", async () => {
  const actual = await vi.importActual<typeof import("../../../lib/adminApi")>(
    "../../../lib/adminApi",
  );
  return { ...actual, adminGet: (...a: unknown[]) => adminGet(...a) };
});

import { ApiError } from "../../../lib/adminApi";
import AuditPage from "../index";

// CopyChip / TimeAgo 依赖 TooltipProvider,页面动作用 useToast → 与其它页面测试一致包裹两 provider。
function renderPage(node: ReactNode) {
  return render(
    <ToastProvider>
      <TooltipProvider>{node}</TooltipProvider>
    </ToastProvider>,
  );
}

const ADMIN_ROW = {
  id: "5",
  admin_id: "42",
  action: "user.patch",
  target: "user:123",
  before: { credits: 100, status: "active" },
  after: { credits: 200, status: "active" },
  ip: "10.0.0.1",
  user_agent: "Mozilla/5.0",
  created_at: new Date().toISOString(),
};
const AGENT_ROW = {
  id: "9",
  user_id: "7",
  session_id: "sess-abc",
  tool: "Bash",
  input_meta: {
    error_class: "process_exit",
    failure_kind: "process_exit",
    exit_code: 2,
    termination_reason: "exit_code",
  },
  input_hash: "aaa111",
  output_hash: "bbb222",
  duration_ms: 120,
  success: false,
  error_msg: null,
  created_at: new Date().toISOString(),
};
const AGENT_STATS = {
  window: "24h",
  rollup: {
    success_calls: 581,
    failure_calls: 26,
    total_calls: 607,
    failure_rate: 26 / 607,
  },
  coverage: {
    scope: "current_online_fleet",
    mode: "best_effort",
    partial: false,
    expected_containers: 8,
    covered_containers: 8,
    started_at: new Date(Date.now() - 60 * 60_000).toISOString(),
    ended_at: new Date().toISOString(),
  },
  failures: {
    events: 26,
    affected_users: 6,
    groups: [
      {
        tool: "Bash",
        error_class: "process_exit",
        events: 15,
        users: 5,
        sessions: 7,
        p50_ms: 120,
        p95_ms: 950,
      },
    ],
  },
};
const SECURITY_ROW = {
  id: "3",
  type: "route_bypass",
  actor_user_id: "88",
  target: "route:/api/admin/secret",
  detail: { path: "/api/admin/secret" },
  ip: "10.0.0.9",
  user_agent: "Mozilla/5.0",
  created_at: new Date().toISOString(),
};
const HOST_ROW = {
  id: 12,
  hostId: "11111111-2222-3333-4444-555555555555",
  operation: "bootstrap.image_pull",
  operationId: "op-1",
  reasonCode: "manual",
  detail: { image: "runtime:v5" },
  actor: "admin:1",
  ts: new Date().toISOString(),
};
const TRACE = {
  trace_id: "tr-abc-123",
  user_id: "42",
  username: "Alice",
  session_key: "sess-xyz",
  agent_id: "agent-1",
  model: "glm-5.2",
  created_at: new Date().toISOString(),
};
const PRODUCT_FRICTION = {
  generated_at: new Date().toISOString(),
  windows: { operational_days: 7, funnel_days: 30 },
  event_summary: {
    last_1h: { total: 0, affected_users: 0, outcomes: { failed: 0, recovered: 0, succeeded: 0, abandoned: 0, pending: 0, cancelled: 0 }, latest_occurrence: null, trace: { total: 0, with_trace: 0, missing_trace: 0 } },
    last_24h: { total: 3, affected_users: 2, outcomes: { failed: 1, recovered: 2, succeeded: 0, abandoned: 0, pending: 0, cancelled: 0 }, latest_occurrence: new Date(Date.now() - 2 * 60 * 60_000).toISOString(), trace: { total: 3, with_trace: 2, missing_trace: 1 } },
    last_7d: { total: 5, affected_users: 2, outcomes: { failed: 1, recovered: 3, succeeded: 1, abandoned: 0, pending: 0, cancelled: 0 }, latest_occurrence: new Date(Date.now() - 2 * 60 * 60_000).toISOString(), trace: { total: 5, with_trace: 4, missing_trace: 1 } },
  },
  events: [{
    surface: "auth", stage: "refresh", code: "REFRESH_RACE",
    journeys_1d: "2", journeys_7d: "3", attempts_1d: "3", attempts_7d: "5",
    failed_7d: "0", recovered_7d: "3", pending_7d: "0", affected_users_7d: "2",
  }],
  models: [{
    model: "qwen3.7-max", attempts_1d: "10", success_1d: "7", failures_1d: "2", cancellations_1d: "1",
    attempts_7d: "40", success_7d: "35", failures_7d: "3", cancellations_7d: "2",
  }],
  model_failures: [{ model: "qwen3.7-max", code: "NO_OUTPUT", failures_1d: "1", failures_7d: "2", affected_users_7d: "2" }],
  images: [{ status: "failed", code: "IMAGE_UPSTREAM_RATE_LIMITED", records: "1", affected_users: "1" }],
  image_attempts: [{ outcome: "failed", code: "IMAGE_UPSTREAM_RATE_LIMITED", attempts_1d: "1", attempts_7d: "1", affected_users_7d: "1" }],
  orders: [{ status: "canceled", orders: "2", affected_users: "2", amount_cents: "2000" }],
  github: [{ status: "failed", code: "workspace_timeout", selections: "1", affected_users: "1", stale: "0", deleted_session: "0", missing_session: "1" }],
  ratings: [{ rating: "down", ratings: "2", affected_users: "2", missing_reason: "1", missing_trace: "0" }],
};

beforeEach(() => {
  adminGet.mockReset();
  adminGet.mockImplementation((path: string) => {
    if (path === "/audit") return Promise.resolve({ rows: [ADMIN_ROW], next_before: null });
    if (path === "/agent-audit")
      return Promise.resolve({ rows: [AGENT_ROW], next_before: null });
    if (path === "/agent-audit/stats") return Promise.resolve(AGENT_STATS);
    if (path === "/security-events")
      return Promise.resolve({ rows: [SECURITY_ROW], next_before: null });
    if (path === "/host-audit")
      return Promise.resolve({ rows: [HOST_ROW], next_before: null });
    if (path === "/product-friction") return Promise.resolve(PRODUCT_FRICTION);
    return Promise.resolve({ rows: [], next_before: null });
  });
});
afterEach(cleanup);

describe("AuditPage", () => {
  test("管理审计渲染 action 与 admin_id,并带 limit=100 拉取", async () => {
    renderPage(<AuditPage />);
    // 动作徽标
    expect(await screen.findByText("user.patch")).toBeTruthy();
    // 操作者 admin_id(CopyChip)
    expect(screen.getByText("42")).toBeTruthy();
    // 首载请求 /audit,limit=100
    const call = adminGet.mock.calls.find((c) => c[0] === "/audit");
    expect(call?.[1]).toMatchObject({ limit: 100 });
  });

  test("点『查看 diff』打开对比,变更字段高亮、未变字段不高亮", async () => {
    renderPage(<AuditPage />);
    await screen.findByText("user.patch");
    fireEvent.click(screen.getByRole("button", { name: "查看 diff" }));

    // Modal 标题
    expect(await screen.findByText("审计变更对比")).toBeTruthy();

    // credits 100 → 200:变更行高亮
    const changed = await screen.findByTestId("diff-row-credits");
    expect(changed.getAttribute("data-changed")).toBe("true");
    expect(changed.className).toContain("bg-warning-soft");

    // status active → active:未变,不高亮
    const same = screen.getByTestId("diff-row-status");
    expect(same.getAttribute("data-changed")).toBe("false");
    expect(same.className).not.toContain("bg-warning-soft");
  });

  test("切到『Agent 工具失败』触发 /agent-audit 拉取并渲染", async () => {
    renderPage(<AuditPage />);
    await screen.findByText("user.patch");
    // 初始不应请求 agent-audit
    expect(adminGet.mock.calls.some((c) => c[0] === "/agent-audit")).toBe(false);

    fireEvent.click(screen.getByRole("tab", { name: "Agent 工具失败" }));

    await waitFor(() => {
      expect(adminGet.mock.calls.some((c) => c[0] === "/agent-audit")).toBe(true);
    });
    // 聚合与失败明细都会显示工具名
    expect((await screen.findAllByText("Bash")).length).toBeGreaterThanOrEqual(2);
    expect(screen.getByText("已上报调用失败率")).toBeTruthy();
    expect(screen.getByText("4.28%")).toBeTruthy();
    expect(screen.getByText("8/8")).toBeTruthy();
    expect(screen.getAllByText("进程异常退出").length).toBeGreaterThanOrEqual(2);
    expect(
      screen.getByText(/明细只记录失败调用，日志行数不等于平台事故数/),
    ).toBeTruthy();
  });

  test("Agent 统计覆盖不完整时明确降级，且零样本不伪造失败率", async () => {
    adminGet.mockImplementation((path: string) => {
      if (path === "/audit") return Promise.resolve({ rows: [ADMIN_ROW], next_before: null });
      if (path === "/agent-audit") return Promise.resolve({ rows: [], next_before: null });
      if (path === "/agent-audit/stats") {
        return Promise.resolve({
          ...AGENT_STATS,
          rollup: { success_calls: 0, failure_calls: 0, total_calls: 0, failure_rate: null },
          coverage: {
            ...AGENT_STATS.coverage,
            partial: true,
            expected_containers: 8,
            covered_containers: 6,
          },
          failures: { events: 0, affected_users: 0, groups: [] },
        });
      }
      return Promise.resolve({ rows: [], next_before: null });
    });

    renderPage(<AuditPage />);
    await screen.findByText("user.patch");
    fireEvent.click(screen.getByRole("tab", { name: "Agent 工具失败" }));

    expect(await screen.findByText("6/8")).toBeTruthy();
    expect(screen.getAllByText(/不是服务等级协议（SLA）/).length).toBe(2);
    const rateCard = screen.getByText("已上报调用失败率").parentElement;
    expect(rateCard?.textContent).toContain("—");
  });

  test("切到『安全事件』触发 /security-events 拉取并渲染", async () => {
    renderPage(<AuditPage />);
    await screen.findByText("user.patch");
    // 初始不应请求 security-events
    expect(adminGet.mock.calls.some((c) => c[0] === "/security-events")).toBe(false);

    fireEvent.click(screen.getByRole("tab", { name: "安全事件" }));

    await waitFor(() => {
      expect(adminGet.mock.calls.some((c) => c[0] === "/security-events")).toBe(true);
    });
    // 类型徽标（route_bypass → 路由放行）
    expect(await screen.findByText("路由放行")).toBeTruthy();
    // 首拉带 limit=100
    const call = adminGet.mock.calls.find((c) => c[0] === "/security-events");
    expect(call?.[1]).toMatchObject({ limit: 100 });
  });

  test("产品摩擦按来源展示尝试、终局与恢复，不把重试当事故相加", async () => {
    renderPage(<AuditPage />);
    await screen.findByText("user.patch");
    fireEvent.click(screen.getByRole("tab", { name: "产品摩擦" }));

    expect((await screen.findAllByText("qwen3.7-max")).length).toBeGreaterThanOrEqual(2);
    expect(adminGet.mock.calls.some((c) => c[0] === "/product-friction")).toBe(true);
    expect(screen.getByText(/重试是过程，不等于终局失败/)).toBeTruthy();
    expect(screen.getByText(/最近 1 小时未继续发生/)).toBeTruthy();
    expect(screen.getByText(/7 天历史数据仅用于复盘/)).toBeTruthy();
    expect(screen.getByText("REFRESH_RACE")).toBeTruthy();
    expect(screen.getByText("24 小时模型尝试").parentElement?.textContent).toContain("10");
    expect(screen.getByText("24 小时终局失败").parentElement?.textContent).toContain("2");
    expect(screen.getByText("7 天自动恢复").parentElement?.textContent).toContain("3");
    expect(screen.getByText("7 天进行中旅程").parentElement?.textContent).toContain("0");
    expect(screen.getByText("终局未成功")).toBeTruthy();
    expect(screen.getByText("待物化会话")).toBeTruthy();
    expect(screen.getByText("NO_OUTPUT")).toBeTruthy();
    expect(screen.getAllByText("IMAGE_UPSTREAM_RATE_LIMITED").length).toBeGreaterThanOrEqual(2);
    expect(screen.getByText("workspace_timeout")).toBeTruthy();
    expect(await screen.findByText("问题卡")).toBeTruthy();
    expect(await screen.findByText("近窗没有问题卡事件。")).toBeTruthy();
  });

  for (const deferred of [false, true]) test(deferred ? "问题卡静态标题不代表数据就绪，延迟响应后仍渲染全部漏斗与裁决" : "问题卡区块有数据时渲染漏斗与裁决", async () => {
    let resolvePayload!: (payload: unknown) => void;
    const pending = new Promise((resolve) => { resolvePayload = resolve; });
    let payload: unknown;
    adminGet.mockImplementation((path: string) => {
      if (path === "/product-friction") {
        payload = {
          ...PRODUCT_FRICTION,
          problemCards: {
            // 与 commercial audit.ts 真实返回同形：双窗对象，行内不带 window（前端展平时补）。
            funnel: {
              last_24h: [{
                code: "upstream_failed",
                path: "immediate",
                reason: "",
                presentation: "red",
                shown: "4",
                recovered: "1",
                failed: "2",
                cancelled: "0",
                pending: "1",
                affected_users: "2",
                p50_recover_ms: 1200,
              }],
              last_7d: [{
                code: "engine_error",
                path: "decision_declined",
                reason: "checkpoint_unsafe",
                presentation: "red",
                shown: "9",
                recovered: "0",
                failed: "9",
                cancelled: "0",
                pending: "0",
                affected_users: "3",
                p50_recover_ms: null,
              }],
            },
            decisions: [{ code: "upstream_failed", outcome: "failed", reason: "checkpoint_unsafe", count: 3 }],
            jobs: [{ code: "upstream_failed", outcome: "recovered", reason: null, count: 2 }],
            fallbacks: [{ code: "interrupted", reason: "visible_fallback", count: 1 }],
          },
        };
        return deferred ? pending : Promise.resolve(payload);
      }
      if (path === "/audit") return Promise.resolve({ rows: [ADMIN_ROW], next_before: null });
      return Promise.resolve({ rows: [], next_before: null });
    });

    renderPage(<AuditPage />);
    await screen.findByText("user.patch");
    fireEvent.click(screen.getByRole("tab", { name: "产品摩擦" }));

    expect(await screen.findByText("问题卡")).toBeTruthy();
    if (deferred) {
      await waitFor(() => expect(adminGet.mock.calls.some((call) => call[0] === "/product-friction")).toBe(true));
      expect(screen.queryAllByText("upstream_failed")).toHaveLength(0);
      resolvePayload(payload);
    }
    expect((await screen.findAllByText("upstream_failed")).length).toBeGreaterThanOrEqual(1);
    expect(screen.getByText("immediate")).toBeTruthy();
    // 双窗对象被展平：24h 与 7d 各一行，window 标由前端补齐。
    expect(screen.getByText("24h")).toBeTruthy();
    expect(screen.getByText("7d")).toBeTruthy();
    expect(screen.getByText("engine_error")).toBeTruthy();
    expect(screen.getAllByText("checkpoint_unsafe").length).toBeGreaterThanOrEqual(1);
    expect(screen.getByText("visible_fallback")).toBeTruthy();
    expect(screen.getByText("1200ms")).toBeTruthy();
    expect(screen.queryByText("近窗没有问题卡事件。")).toBeNull();
  });

  test("问题卡字段缺失时显示空态且不崩", async () => {
    adminGet.mockImplementation((path: string) => {
      if (path === "/product-friction") {
        return Promise.resolve({
          ...PRODUCT_FRICTION,
          problemCards: {},
        });
      }
      if (path === "/audit") return Promise.resolve({ rows: [ADMIN_ROW], next_before: null });
      return Promise.resolve({ rows: [], next_before: null });
    });

    renderPage(<AuditPage />);
    await screen.findByText("user.patch");
    fireEvent.click(screen.getByRole("tab", { name: "产品摩擦" }));

    expect(await screen.findByText("问题卡")).toBeTruthy();
    expect(await screen.findByText("近窗没有问题卡事件。")).toBeTruthy();
    expect(screen.getByText("暂无裁决")).toBeTruthy();
    expect(screen.getByText("暂无任务")).toBeTruthy();
    expect(screen.getByText("暂无占位")).toBeTruthy();
  });

  test("请求ID反查成功 → 弹卡片展示归属信息", async () => {
    adminGet.mockImplementation((path: string) => {
      if (path.startsWith("/trace/")) return Promise.resolve({ trace: TRACE });
      if (path === "/audit") return Promise.resolve({ rows: [ADMIN_ROW], next_before: null });
      return Promise.resolve({ rows: [], next_before: null });
    });

    renderPage(<AuditPage />);
    const input = await screen.findByLabelText("请求ID反查输入");
    fireEvent.change(input, { target: { value: "tr-abc-123" } });
    fireEvent.click(screen.getByRole("button", { name: "反查" }));

    // Modal 标题 + 模型字段（唯一）+ 一键跳转瀑布与用户详情深链
    expect(await screen.findByText("请求ID反查")).toBeTruthy();
    expect(await screen.findByText("glm-5.2")).toBeTruthy();
    expect(screen.getByText("查看分阶段耗时瀑布").closest("a")?.getAttribute("href")).toBe(
      "#tab=traceWaterfall&traceId=tr-abc-123",
    );
    expect(screen.getByText("查看用户详情").closest("a")?.getAttribute("href")).toBe(
      "#tab=users&q=42",
    );
    // 命中的 trace 路径（encodeURIComponent 后仍以 /trace/ 起头）
    expect(adminGet.mock.calls.some((c) => String(c[0]).startsWith("/trace/"))).toBe(true);
  });

  test("请求ID反查 404 → 显示未找到该请求ID", async () => {
    adminGet.mockImplementation((path: string) => {
      if (path.startsWith("/trace/"))
        return Promise.reject(new ApiError({ status: 404, message: "trace not found" }));
      if (path === "/audit") return Promise.resolve({ rows: [ADMIN_ROW], next_before: null });
      return Promise.resolve({ rows: [], next_before: null });
    });

    renderPage(<AuditPage />);
    const input = await screen.findByLabelText("请求ID反查输入");
    fireEvent.change(input, { target: { value: "missing-id" } });
    fireEvent.click(screen.getByRole("button", { name: "反查" }));

    expect(await screen.findByText("未找到该请求ID")).toBeTruthy();
  });

  test("主机审计列表展示语义摘要，详情抽屉中文化键名且支持上一条/下一条翻阅", async () => {
    const SECOND_HOST_ROW = {
      ...HOST_ROW,
      id: 13,
      operation: "host.drain",
      operationId: "op-2",
      reasonCode: "maintenance",
      detail: { reason: "例行维护" },
      actor: "admin:2",
    };
    adminGet.mockImplementation((path: string) => {
      if (path === "/audit") return Promise.resolve({ rows: [ADMIN_ROW], next_before: null });
      if (path === "/host-audit")
        return Promise.resolve({ rows: [HOST_ROW, SECOND_HOST_ROW], next_before: null });
      return Promise.resolve({ rows: [], next_before: null });
    });

    renderPage(<AuditPage />);
    await screen.findByText("user.patch");
    fireEvent.click(screen.getByRole("tab", { name: "主机审计" }));

    // 列表展示简明语义摘要而非裸 JSON
    expect(await screen.findByText("镜像：runtime:v5")).toBeTruthy();
    expect(screen.queryByText('{"image":"runtime:v5"}')).toBeNull();

    // 点开第一行 → 右侧抽屉展示中文键名
    fireEvent.click(screen.getByText("bootstrap.image_pull"));
    expect(await screen.findByText("主机审计详情")).toBeTruthy();
    expect(screen.getByText("操作 ID")).toBeTruthy();
    expect(screen.getByText("第 1 / 2 条")).toBeTruthy();

    // 点「下一条」连续翻阅至第二条
    fireEvent.click(screen.getByRole("button", { name: "下一条" }));
    expect(await screen.findByText("第 2 / 2 条")).toBeTruthy();
    expect(screen.getByText("op-2")).toBeTruthy();
  });
});
