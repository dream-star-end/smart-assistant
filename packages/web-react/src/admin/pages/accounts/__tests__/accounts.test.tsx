import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import type { ReactNode } from "react";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { ToastProvider, TooltipProvider } from "../../../../components/ui";

// chart.js 动态 import 在 jsdom 无 canvas 上下文 —— stub 掉,避免异步噪声。
vi.mock("chart.js/auto", () => ({ default: class { destroy() {} } }));

// 页面依赖 Toast/Tooltip Provider(main.tsx 提供),测试内等价包裹。
function renderPage(node: ReactNode) {
  return render(
    <ToastProvider>
      <TooltipProvider>{node}</TooltipProvider>
    </ToastProvider>,
  );
}

const adminGet = vi.fn();
const adminSend = vi.fn();
vi.mock("../../../lib/adminApi", async () => {
  const actual = await vi.importActual<typeof import("../../../lib/adminApi")>("../../../lib/adminApi");
  return { ...actual, adminGet: (...a: unknown[]) => adminGet(...a), adminSend: (...a: unknown[]) => adminSend(...a) };
});

import { AccountFormModal } from "../AccountFormModal";
import AccountsPage from "../index";

const ROW = {
  id: "7",
  provider: "claude",
  group_id: null,
  label: "acct-tokyo",
  plan: "max",
  status: "cooldown",
  health_score: 50,
  cooldown_until: new Date(Date.now() + 3600_000).toISOString(),
  oauth_expires_at: null,
  subscription_end_at: null,
  last_used_at: new Date(Date.now() - 120_000).toISOString(),
  last_error: null,
  success_count: "100",
  fail_count: "3",
  quota_remaining: null,
  quota_5h_pct: 42,
  quota_5h_resets_at: null,
  quota_7d_pct: null,
  quota_7d_resets_at: null,
  quota_updated_at: new Date().toISOString(),
  egress_proxy: null,
  has_egress_proxy: true,
  egress_proxy_id: "1",
  egress_proxy_pool_label: "tokyo-1",
  egress_host_uuid: null,
  has_refresh_token: true,
  cursor_quota_class: null,
  created_at: new Date().toISOString(),
  updated_at: new Date().toISOString(),
  today_requests: 20,
  today_errors: 1,
};

const STATS = {
  total: 12, active: 8, cooldown: 1, disabled: 2, banned: 1,
  expired_refreshable: 0, expired_unrefreshable: 0, expiring_24h: 2,
  today_requests: 500, today_errors: 5,
};

beforeEach(() => {
  adminGet.mockReset();
  adminSend.mockReset();
  sessionStorage.clear();
  adminGet.mockImplementation((path: string) => {
    if (path === "/accounts") return Promise.resolve({ rows: [ROW] });
    if (path === "/accounts/stats") return Promise.resolve(STATS);
    // 空快照 → donut 走占位,不渲染 canvas
    if (path === "/stats/account-pool")
      return Promise.resolve({ total: 0, active: 0, cooldown: 0, disabled: 0, banned: 0, avg_health: 0, today_success_rate: 1 });
    return Promise.resolve({ rows: [] });
  });
});
afterEach(cleanup);

describe("AccountsPage", () => {
  test("渲染 KPI + 账号行,列表带 status 参数拉取", async () => {
    renderPage(<AccountsPage />);
    expect(await screen.findByText("acct-tokyo")).toBeTruthy();
    expect(screen.getByText("Claude")).toBeTruthy();
    expect(screen.getByText("Cursor(Box)")).toBeTruthy();
    expect(screen.getByText("Codex")).toBeTruthy();
    // KPI:可用 / 冷却
    expect(screen.getByText("8 / 1")).toBeTruthy();
    // 总账号
    expect(screen.getByText("12")).toBeTruthy();
    // 列表请求带上默认(空)status 与 with_stats
    const listCall = adminGet.mock.calls.find((c) => c[0] === "/accounts");
    expect(listCall?.[1]).toMatchObject({ with_stats: 1, limit: 500 });
  });

  test("删除账号:确认后调用 DELETE 端点", async () => {
    adminSend.mockResolvedValue({ deleted: true });
    renderPage(<AccountsPage />);
    await screen.findByText("acct-tokyo");
    fireEvent.click(screen.getByRole("button", { name: "删除" }));
    // 确认框出现
    const dialog = await screen.findByText("删除账号 #7");
    expect(dialog).toBeTruthy();
    // 点确认(confirmText=删除)
    const confirmBtn = screen.getAllByRole("button", { name: "删除" }).find((b) =>
      b.className.includes("bg-danger"),
    );
    fireEvent.click(confirmBtn!);
    await waitFor(() =>
      expect(adminSend).toHaveBeenCalledWith("DELETE", "/accounts/7"),
    );
  });

  test("点击编辑打开编辑模态(拉表单依赖)", async () => {
    renderPage(<AccountsPage />);
    await screen.findByText("acct-tokyo");
    fireEvent.click(screen.getByRole("button", { name: "编辑" }));
    expect(await screen.findByText("编辑账号 #7")).toBeTruthy();
    // 模态开窗即拉 egress-proxies + account-groups 依赖
    await waitFor(() => {
      expect(adminGet.mock.calls.some((c) => c[0] === "/egress-proxies")).toBe(true);
      expect(adminGet.mock.calls.some((c) => c[0] === "/account-groups")).toBe(true);
    });
  });

  test("按 Cursor / CCB / Codex 分组展示", async () => {
    adminGet.mockImplementation((path: string) => {
      if (path === "/accounts") {
        return Promise.resolve({
          rows: [
            { ...ROW, id: "1", provider: "cursor", label: "cursor-slot-1" },
            { ...ROW, id: "7", provider: "claude", label: "acct-tokyo" },
            { ...ROW, id: "9", provider: "codex", label: "codex-main" },
          ],
        });
      }
      if (path === "/accounts/stats") return Promise.resolve(STATS);
      if (path === "/stats/account-pool") {
        return Promise.resolve({ total: 0, active: 0, cooldown: 0, disabled: 0, banned: 0, avg_health: 0, today_success_rate: 1 });
      }
      return Promise.resolve({ rows: [] });
    });
    renderPage(<AccountsPage />);
    expect(await screen.findByText("cursor-slot-1")).toBeTruthy();
    expect(screen.getByText("acct-tokyo")).toBeTruthy();
    expect(screen.getByText("codex-main")).toBeTruthy();
    expect(screen.getByText("Cursor 订阅账号 · 1 条")).toBeTruthy();
    expect(screen.getByText("Claude Code 订阅账号 · 1 条")).toBeTruthy();
    expect(screen.getByText("Codex 订阅账号 · 1 条")).toBeTruthy();
  });

  test.each(["session", "api_key"])("Cursor %s: 仅会话凭据展示 Sand 与 Box 操作", async (credential) => {
    const account = {
      ...ROW, provider: "cursor", cursor_credential_kind: credential, cursor_quota_class: "other_ok",
      oauth_expires_at: new Date(Date.now() + 86_400_000).toISOString(),
    };
    const defaults = adminGet.getMockImplementation()!;
    adminGet.mockImplementation((path: string) =>
      path === "/accounts" ? Promise.resolve({ rows: [account] }) : defaults(path),
    );
    renderPage(<AccountsPage />);
    const table = (await screen.findByText("acct-tokyo")).closest("section")!;
    expect(within(table).queryByTitle("OAuth 到期")).toBeNull();
    expect(within(table).getByText("套餐 / 账期")).toBeTruthy();
    fireEvent.pointerDown(within(table).getByRole("button", { name: "更多操作" }), {
      button: 0, ctrlKey: false, pointerType: "mouse",
    });
    expect(await screen.findByRole("menuitem", { name: /重置配额分类/ })).toBeTruthy();
    for (const name of ["Cursor 额度 / 用量", "Box 内的 Claude Code 账号", "立即刷新 Sand 用量"]) {
      expect(Boolean(screen.queryByRole("menuitem", { name }))).toBe(credential === "session");
    }
    expect(screen.queryByRole("menuitem", { name: "立即刷新 Grok 额度" })).toBeNull();
  });

  const GROK_ROW = {
    ...ROW,
    id: "12",
    provider: "grok",
    label: "grok-build-1",
    status: "active",
    cooldown_until: null,
    grok_credit_usage_pct: 67,
    grok_build_usage_pct: 41.2,
    grok_credit_period_start: new Date(Date.now() - 3 * 86400_000).toISOString(),
    grok_credit_period_end: new Date(Date.now() + 4 * 86400_000).toISOString(),
    grok_subscription_tier: "SuperGrokPro",
    grok_usage_updated_at: new Date().toISOString(),
    grok_usage_error: null,
  };

  function mockGrokAccounts() {
    adminGet.mockImplementation((path: string) => {
      if (path === "/accounts") return Promise.resolve({ rows: [GROK_ROW] });
      if (path === "/accounts/stats") return Promise.resolve(STATS);
      if (path === "/stats/account-pool") {
        return Promise.resolve({ total: 0, active: 0, cooldown: 0, disabled: 0, banned: 0, avg_health: 0, today_success_rate: 1 });
      }
      return Promise.resolve({ rows: [] });
    });
  }

  test("grok 行渲染周额度 Badge", async () => {
    mockGrokAccounts();
    renderPage(<AccountsPage />);
    const grokDesc = await screen.findByText("Grok Build 订阅账号 · 1 条");
    const grokSection = grokDesc.closest("section");
    expect(grokSection).toBeTruthy();
    expect(within(grokSection!).getByText("已用 67%")).toBeTruthy();
    expect(within(grokSection!).getByText("SuperGrokPro")).toBeTruthy();
  });

  test("grok 段:统一的使用额度列(每周窗口)+ 订阅档,无 Cursor 专属列", async () => {
    mockGrokAccounts();
    renderPage(<AccountsPage />);
    const grokDesc = await screen.findByText("Grok Build 订阅账号 · 1 条");
    const grokSection = grokDesc.closest("section")!;
    expect(within(grokSection).getByText("使用额度")).toBeTruthy();
    expect(within(grokSection).getByText("每周")).toBeTruthy();
    expect(within(grokSection).getByText("订阅档")).toBeTruthy();
    expect(within(grokSection).queryByText("套餐 / 账期")).toBeNull();
  });

  test("grok 行更多操作含立即刷新 Grok 额度", async () => {
    mockGrokAccounts();
    renderPage(<AccountsPage />);
    await screen.findByText("grok-build-1");
    // Radix DropdownMenu Trigger 在 pointerdown 开启(click 不够)。
    fireEvent.pointerDown(screen.getByRole("button", { name: "更多操作" }), {
      button: 0,
      ctrlKey: false,
      pointerType: "mouse",
    });
    expect(await screen.findByRole("menuitem", { name: "立即刷新 Grok 额度" })).toBeTruthy();
    expect(screen.getByRole("menuitem", { name: "Grok 额度 / 用量" })).toBeTruthy();
  });

  test("冷却中账号行内直出「释放冷却」按钮，点击确认调用 reset-cooldown", async () => {
    adminSend.mockResolvedValue({ ok: true });
    renderPage(<AccountsPage />);
    await screen.findByText("acct-tokyo");
    // 状态构成与调度策略默认折叠，释放首屏空间
    expect(screen.getByText(/状态构成与统一调度策略/)).toBeTruthy();
    expect(screen.queryByText("订阅账号状态构成")).toBeNull();
    // 冷却中账号直接露出「释放冷却」按钮
    fireEvent.click(screen.getByRole("button", { name: "释放冷却" }));
    expect(await screen.findByText("释放账号冷却 #7")).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "确定" }));
    await waitFor(() =>
      expect(adminSend).toHaveBeenCalledWith("POST", "/accounts/7/reset-cooldown"),
    );
  });
});

describe("provider-specific form boundaries", () => {
  test("no active proxy: direct key creation keeps its fields and sends no OAuth proxy", async () => {
    adminSend.mockResolvedValueOnce({ account: { id: "9" } });
    renderPage(<AccountFormModal mode="create" open onOpenChange={vi.fn()} onSaved={vi.fn()} />);
    await screen.findByText(/该 provider 需要代理池 active 条目/);
    fireEvent.click(screen.getByRole("combobox"));
    const options = await screen.findAllByRole("option");
    expect(options.map((o) => o.textContent)).toEqual(["Cursor", "CCB", "Codex", "Grok Build"]);
    fireEvent.click(options[0]!);
    fireEvent.change(await screen.findByLabelText(/label.*账号标签/), { target: { value: "  direct  " } });
    const create = screen.getByRole("button", { name: "创建" });
    fireEvent.click(create);
    expect(await screen.findByText("Cursor API Key 必填")).toBeTruthy();
    expect(adminSend).not.toHaveBeenCalled();
    expect(screen.queryByText(/oauth_refresh_token/)).toBeNull();
    fireEvent.change(screen.getByLabelText(/Cursor API Key/), { target: { value: "  test-fixture  " } });
    fireEvent.click(create);
    await waitFor(() => expect(adminSend).toHaveBeenCalledTimes(1));
    expect(adminSend).toHaveBeenCalledWith("POST", "/accounts", {
      label: "direct", plan: "pro", provider: "cursor", oauth_token: "test-fixture",
      cursor_credential_kind: "api_key", cursor_sand_enabled: false, cursor_quota_class: "unknown",
    });
  });

  test("editing a direct session locks Sand and preserves blank credentials", async () => {
    adminSend.mockResolvedValueOnce({});
    const account = {
      ...ROW, provider: "cursor", cursor_credential_kind: "session" as const, cursor_auth_id: null,
      cursor_sand_enabled: false, egress_proxy_id: null,
    };
    renderPage(<AccountFormModal mode="edit" account={account} open onOpenChange={vi.fn()} onSaved={vi.fn()} />);
    expect(await screen.findByText("Cursor 会话 accessToken (留空则不修改)")).toBeTruthy();
    expect(screen.getByText("Cursor 会话 refreshToken (留空不改)")).toBeTruthy();
    const sand = screen.getByRole<HTMLInputElement>("checkbox");
    expect(sand.checked && sand.disabled).toBe(true);
    fireEvent.click(screen.getByRole("button", { name: "保存" }));
    await waitFor(() => expect(adminSend).toHaveBeenCalledWith("PATCH", "/accounts/7", {
      label: ROW.label, status: ROW.status, plan: ROW.plan,
      cursor_sand_enabled: true, cursor_quota_class: "unknown",
    }));
  });
});
