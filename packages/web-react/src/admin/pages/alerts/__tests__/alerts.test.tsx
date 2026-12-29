import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import type { ReactNode } from "react";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { ToastProvider, TooltipProvider } from "../../../../components/ui";
import { collapseEventTypes } from "../EventPicker";
import { activationBadge, friendlyTestError } from "../constants";
import * as copilotLaunch from "../../../lib/adminCopilotLaunch";
import AlertsPage from "../index";
import type { AlertChannel, CoverageRow, EventMeta, RuleStateRow } from "../types";
import { useReloadable } from "../useReloadable";

// adminApi 走 mock（保留真实 ApiError,便于 instanceof 分支）;只桩 adminGet/adminSend/adminText。
const adminGet = vi.fn();
const adminSend = vi.fn();
vi.mock("../../../lib/adminApi", async () => {
  const actual =
    await vi.importActual<typeof import("../../../lib/adminApi")>("../../../lib/adminApi");
  return {
    ...actual,
    adminGet: (...a: unknown[]) => adminGet(...a),
    adminSend: (...a: unknown[]) => adminSend(...a),
    adminText: vi.fn(),
  };
});

const EVENTS: EventMeta[] = [
  { event_type: "payment.failed", severity: "critical", group: "payment", description: "支付失败", trigger: "passive" },
  { event_type: "ops.monitor_check_failed", severity: "warning", group: "ops", description: "监控失败", trigger: "passive" },
];

const CH_TG: AlertChannel = {
  id: "1", admin_id: "1", channel_type: "telegram", label: "ops-tg", enabled: true,
  severity_min: "warning", event_types: [], activation_status: "active",
  last_inbound_at: null, last_send_at: "2026-07-10T00:00:00Z", last_error: null,
  has_context_token: false, created_at: "2026-07-01T00:00:00Z", updated_at: "2026-07-01T00:00:00Z",
};
const CH_AIBOT: AlertChannel = {
  id: "2", admin_id: "1", channel_type: "wecom_aibot", label: "ops-aibot", enabled: true,
  severity_min: "critical", event_types: ["payment.failed"], activation_status: "active",
  last_inbound_at: null, last_send_at: null, last_error: null, has_context_token: false,
  created_at: "2026-07-01T00:00:00Z", updated_at: "2026-07-01T00:00:00Z",
  aibot_bot_id: "bot", aibot_bound: false, aibot_conn_state: "connected",
};

const COVERAGE: CoverageRow[] = [
  { event_type: "ops.monitor_check_failed", group: "ops", severity: "warning", description: "监控失败", trigger: "passive", subscriber_count: 0, deliverable_count: 0, last_fired_at: null, last_severity: null },
  { event_type: "payment.failed", group: "payment", severity: "critical", description: "支付失败", trigger: "passive", subscriber_count: 2, deliverable_count: 2, last_fired_at: "2026-07-09T00:00:00Z", last_severity: "critical" },
];

const RULES: RuleStateRow[] = [
  { rule_id: "account_pool.all_down", firing: true, acked: false, acked_at: null, acked_by: null, dedupe_key: "k", last_transition_at: "2026-07-09T00:00:00Z", last_evaluated_at: "2026-07-10T00:00:00Z", last_payload: { n: 1, runbook_url: "https://ops.example/runbooks/pool", incident_id: "9" }, classification: "firing", stale: false, classification_basis: { stale_after_minutes: 15, recovered_within_hours: 24 } },
  { rule_id: "legacy.retired", firing: true, acked: false, acked_at: null, acked_by: null, dedupe_key: null, last_transition_at: "2026-06-01T00:00:00Z", last_evaluated_at: "2026-06-01T00:00:00Z", last_payload: {}, classification: "stale", stale: true, classification_basis: { stale_after_minutes: 15, recovered_within_hours: 24 } },
];

function routeGet(path: string): Promise<unknown> {
  switch (path) {
    case "/alerts/events": return Promise.resolve({ rows: EVENTS });
    case "/alerts/channels": return Promise.resolve({ rows: [CH_TG, CH_AIBOT] });
    case "/alerts/outbox": return Promise.resolve({ rows: [], next_before: null });
    case "/alerts/silences": return Promise.resolve({ rows: [] });
    case "/alerts/rule-states": return Promise.resolve({ rows: RULES });
    case "/alerts/events/coverage": return Promise.resolve({ rows: COVERAGE });
    default: return Promise.resolve({ rows: [] });
  }
}

function renderPage(node: ReactNode) {
  return render(
    <ToastProvider>
      <TooltipProvider>{node}</TooltipProvider>
    </ToastProvider>,
  );
}

beforeEach(() => {
  adminGet.mockReset();
  adminSend.mockReset();
  adminGet.mockImplementation((path: string) => routeGet(path));
  adminSend.mockResolvedValue({});
});
afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  vi.useRealTimers();
});

describe("AlertsPage 通道区", () => {
  test("渲染通道卡:类型/就绪徽标/订阅数/aibot 待绑定提示", async () => {
    renderPage(<AlertsPage />);
    // 默认落地事件流 Tab，行动队列常驻顶部含排障手册 / 资源 / incident 深链
    expect(await screen.findByText("当前行动队列")).toBeTruthy();
    expect(screen.getByText("排障手册").closest("a")?.getAttribute("href")).toBe("https://ops.example/runbooks/pool");
    expect(screen.getByText("事故 #9").closest("a")?.getAttribute("href")).toBe("#tab=selfheal&incident_id=9");
    expect(screen.getByText("查看服务池").closest("a")?.getAttribute("href")).toBe("#tab=pools");

    fireEvent.click(screen.getByRole("tab", { name: "通道" }));
    expect(await screen.findByText("ops-tg")).toBeTruthy();
    expect(screen.getByText("ops-aibot")).toBeTruthy();
    expect(screen.getByText("Telegram")).toBeTruthy();
    expect(screen.getByText("企业微信智能机器人")).toBeTruthy();
    // telegram active → 就绪;aibot connected+未绑定 → 已连接·待绑定 + 显著提示
    expect(screen.getByText("就绪")).toBeTruthy();
    expect(screen.getByText("已连接·待绑定")).toBeTruthy();
    expect(screen.getByText(/给该机器人发一条消息/)).toBeTruthy();
    expect(screen.getByText("订阅全部")).toBeTruthy();
    expect(screen.getByText("订阅 1 种")).toBeTruthy();
  });

  test("测试送达打 POST /alerts/channels/:id/test", async () => {
    renderPage(<AlertsPage />);
    fireEvent.click(screen.getByRole("tab", { name: "通道" }));
    await screen.findByText("ops-tg");
    fireEvent.click(screen.getAllByText("测试送达")[0]);
    await waitFor(() =>
      expect(adminSend).toHaveBeenCalledWith("POST", "/alerts/channels/1/test", {}),
    );
  });

  test("删除通道走确认弹窗后打 DELETE", async () => {
    renderPage(<AlertsPage />);
    fireEvent.click(screen.getByRole("tab", { name: "通道" }));
    await screen.findByText("ops-tg");
    fireEvent.click(screen.getAllByText("删除")[0]);
    const dialog = await screen.findByRole("dialog");
    fireEvent.click(within(dialog).getByRole("button", { name: "删除" }));
    await waitFor(() =>
      expect(adminSend).toHaveBeenCalledWith("DELETE", "/alerts/channels/1"),
    );
  });

  test("无触发告警时呈现安心白话提示，并支持一键请运维专家解读告警", async () => {
    const launchSpy = vi.spyOn(copilotLaunch, "launchAdminOpsExpert").mockImplementation(() => {});
    adminGet.mockImplementation((path: string) => {
      if (path === "/alerts/rule-states") return Promise.resolve({ rows: [] });
      return routeGet(path);
    });
    renderPage(<AlertsPage />);
    expect(await screen.findByText("当前一切正常，没有任何触发中或待处理的告警")).toBeTruthy();
    expect(screen.getByText("运行平稳 · 无触发告警")).toBeTruthy();

    fireEvent.click(screen.getByRole("button", { name: "请运维专家解读告警" }));
    expect(launchSpy).toHaveBeenCalledTimes(1);
    expect(launchSpy.mock.calls[0]?.[0]).toContain("admin-ops");
  });
});

describe("AlertsPage 分区切换", () => {
  test("默认落地事件流拉取 outbox", async () => {
    renderPage(<AlertsPage />);
    await waitFor(() =>
      expect(adminGet.mock.calls.some((c) => c[0] === "/alerts/outbox")).toBe(true),
    );
  });

  test("规则与覆盖:孤儿事件横幅 + 展示 ops 运维组 + 中文化状态与 JSON 抽屉", async () => {
    renderPage(<AlertsPage />);
    fireEvent.click(screen.getByRole("tab", { name: "规则与覆盖" }));
    // 覆盖矩阵:1 个事件无人订阅 → 红色横幅
    expect(await screen.findByText(/没有主动通道订阅/)).toBeTruthy();
    expect(screen.getByText(/仅会写入管理员站内信兜底/)).toBeTruthy();
    // 新 ops.* 运维组必须展示(旧 vanilla 漏了它)
    expect(screen.getByText("运维")).toBeTruthy();
    // 中文化表头与状态徽标可见
    expect(screen.getByText("规则编号")).toBeTruthy();
    expect(screen.getByText("去重键")).toBeTruthy();
    expect(screen.getAllByText("触发中").length).toBeGreaterThanOrEqual(1);
    expect(screen.getAllByText("陈旧").length).toBeGreaterThanOrEqual(1);
    // 单元格展示人类摘要而非直接截断 JSON；点击 JSON 按钮打开完整抽屉
    expect(screen.getByText("关联事故 #9")).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "JSON" }));
    const sheet = await screen.findByRole("dialog", { name: "规则详情 account_pool.all_down" });
    expect(within(sheet).getByText(/"incident_id": "9"/)).toBeTruthy();
    fireEvent.click(within(sheet).getByRole("button", { name: "关闭" }));

    // 关键词搜索 + 仅看异常/触发中筛选
    const search = screen.getByPlaceholderText("搜索规则编号、去重键或详情…");
    fireEvent.change(search, { target: { value: "legacy" } });
    fireEvent.keyDown(search, { key: "Enter" });
    await waitFor(() => expect(screen.queryByText("关联事故 #9")).toBeNull());
    fireEvent.click(screen.getByRole("button", { name: /重置筛选/ }));
    expect(await screen.findByText("关联事故 #9")).toBeTruthy();
  });

  test("事件流:中文化状态、一键重试全部失败项与完整报错抽屉", async () => {
    const failedRows = [
      {
        id: "ob-1",
        event_type: "payment.failed",
        severity: "critical",
        status: "failed",
        title: "支付网关超时",
        body: "details",
        payload: {},
        channel_id: "1",
        attempts: 2,
        last_error: "HTTP 502 Bad Gateway from upstream webhook endpoint",
        next_attempt_at: "2026-07-10T00:05:00Z",
        created_at: "2026-07-10T00:00:00Z",
        sent_at: null,
      },
      {
        id: "ob-2",
        event_type: "ops.monitor_check_failed",
        severity: "warning",
        status: "sent",
        title: "巡检恢复",
        body: "",
        payload: {},
        channel_id: "1",
        attempts: 1,
        last_error: null,
        next_attempt_at: "2026-07-10T00:05:00Z",
        created_at: "2026-07-10T00:01:00Z",
        sent_at: "2026-07-10T00:01:05Z",
      },
    ];
    adminGet.mockImplementation((path: string) => {
      if (path === "/alerts/outbox") return Promise.resolve({ rows: failedRows, next_before: null });
      return routeGet(path);
    });
    renderPage(<AlertsPage />);
    expect(await screen.findByText("失败")).toBeTruthy();
    expect(screen.getByText("已发送")).toBeTruthy();
    // 严重度中文化 + 通道名解析
    expect(screen.getByText("严重")).toBeTruthy();
    expect(screen.getAllByText("ops-tg").length).toBeGreaterThanOrEqual(1);

    // 点击截断报错打开完整报错抽屉
    fireEvent.click(screen.getByRole("button", { name: /HTTP 502 Bad Gateway/ }));
    const errDialog = await screen.findByRole("dialog", { name: "投递报错详情 #ob-1" });
    expect(within(errDialog).getByText(/完整报错信息/)).toBeTruthy();
    fireEvent.click(within(errDialog).getAllByRole("button", { name: "关闭" })[0]!);

    // 一键重试全部失败项
    fireEvent.click(screen.getByRole("button", { name: "一键重试全部失败项（1）" }));
    await waitFor(() =>
      expect(adminSend).toHaveBeenCalledWith("POST", "/alerts/outbox/ob-1/retry"),
    );
  });

  test("行动队列静默按钮在当前页弹出预填 rule_id 的静默弹窗，不强切 Tab", async () => {
    renderPage(<AlertsPage />);
    await screen.findByText("account_pool.all_down");
    expect(screen.getByRole("tab", { name: "事件流" }).getAttribute("aria-selected")).toBe("true");
    const freshRow = screen.getByText("account_pool.all_down").closest("li");
    if (!freshRow) throw new Error("fresh action row not found");
    fireEvent.click(within(freshRow).getByRole("button", { name: "静默" }));
    const dialog = await screen.findByRole("dialog", { name: "新建静默" });
    expect((within(dialog).getByDisplayValue("account_pool.all_down") as HTMLInputElement).value).toBe("account_pool.all_down");
    fireEvent.click(within(dialog).getByRole("button", { name: "取消" }));
    // 仍在当前「事件流」Tab，未丢失上下文
    expect(screen.getByRole("tab", { name: "事件流" }).getAttribute("aria-selected")).toBe("true");

    const staleRow = screen.getByText("legacy.retired").closest("li");
    if (!staleRow) throw new Error("stale action row not found");
    expect(within(staleRow).getByText("陈旧")).toBeTruthy();
    expect(within(staleRow).queryByRole("button", { name: "确认" })).toBeNull();
    expect(within(staleRow).getByText(/最近一次记录为触发中/)).toBeTruthy();
    fireEvent.click(within(staleRow).getByRole("button", { name: "静默" }));
    const reopened = await screen.findByRole("dialog", { name: "新建静默" });
    expect((within(reopened).getByDisplayValue("legacy.retired") as HTMLInputElement).value).toBe("legacy.retired");
  });
});

describe("纯函数", () => {
  test("collapseEventTypes:全勾折叠成空数组=全部订阅", () => {
    const all = ["a.x", "b.y", "c.z"];
    expect(collapseEventTypes(["a.x", "b.y", "c.z"], all)).toEqual([]);
    expect(collapseEventTypes(["a.x"], all)).toEqual(["a.x"]);
    expect(collapseEventTypes([], all)).toEqual([]);
  });

  test("activationBadge:aibot 连接未绑定 = 已连接·待绑定(warning)", () => {
    const b = activationBadge(CH_AIBOT);
    expect(b.text).toBe("已连接·待绑定");
    expect(b.tone).toBe("warning");
  });

  test("friendlyTestError:pending 409 → 中文可操作指引", () => {
    const msg = friendlyTestError({
      message: "channel not active: pending",
      issue: () => undefined,
    });
    expect(msg).toContain("等待激活");
  });
});

describe("自动刷新生命周期", () => {
  test("定时刷新在组件卸载后停止", async () => {
    vi.useFakeTimers();
    const fetcher = vi.fn().mockResolvedValue({ value: 1 });
    function Harness() {
      useReloadable(fetcher, [], { intervalMs: 1_000 });
      return <div>polling</div>;
    }
    const view = render(<Harness />);
    await act(async () => { await Promise.resolve(); });
    expect(fetcher).toHaveBeenCalledTimes(1);
    await act(async () => {
      vi.advanceTimersByTime(1_000);
      await Promise.resolve();
    });
    expect(fetcher).toHaveBeenCalledTimes(2);
    view.unmount();
    await act(async () => {
      vi.advanceTimersByTime(2_000);
      await Promise.resolve();
    });
    expect(fetcher).toHaveBeenCalledTimes(2);
    vi.useRealTimers();
  });
});

describe("iLink QR 编码(vendored qrcode-generator)", () => {
  test("qrDataUrl 把短链字符串编码成 data:image gif", async () => {
    const { qrDataUrl } = await import("../../../../lib/qr");
    const url = qrDataUrl("https://liteapp.weixin.qq.com/x/abc123");
    expect(url.startsWith("data:image/gif")).toBe(true);
    expect(url.length).toBeGreaterThan(64);
  });
});
