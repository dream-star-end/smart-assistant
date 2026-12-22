import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";

vi.mock("../../../lib/adminApi", () => ({
  adminGet: vi.fn(),
  adminSend: vi.fn(),
  ApiError: class ApiError extends Error {
    status?: number;
  },
}));
vi.mock("chart.js/auto", () => ({ default: class { destroy() {} } }));

import { adminGet, adminSend } from "../../../lib/adminApi";
import PricingPage from "../index";

const zero = {
  requests: 0,
  input_tokens: "0",
  output_tokens: "0",
  cache_read_tokens: "0",
  credits: "0",
};
const model = {
  model_id: "gpt-5.6",
  display_name: "GPT X",
  input_per_mtok: "100",
  output_per_mtok: "200",
  cache_read_per_mtok: "10",
  cache_write_per_mtok: "20",
  multiplier: "2.000",
  enabled: true,
  sort_order: 0,
  updated_at: "2026-07-01T00:00:00Z",
  updated_by: null,
  visibility: "public",
  extra_system_prompt: null,
  default_effort: null,
  lock_version: 5,
  provider: { id: "codex" },
  effort: { applicable: false, allowed: [] },
  inflight: null,
  usage: { d1: zero, d7: zero },
};
const provider = {
  id: "deepseek",
  display_name: "DeepSeek",
  endpoint: "https://api.deepseek.com",
  egress: "proxy",
  keyConfigured: true,
  probeEnabled: true,
  subscription_expires_at: null,
  notes: null,
  concurrency_limit: null,
  ops_updated_at: null,
  health: { effective: "healthy", mode: "auto", observed: "healthy", since: null, reason: null },
  latest: null,
  samples: [],
  inflight_current: 0,
  usage_d1: { requests: 0, tokens: "0", credits: "0" },
};

function mockGet() {
  vi.mocked(adminGet).mockImplementation(async (path: string) => {
    if (path === "/model-ops") {
      return { models: [model], providers: [provider], stats: { source: "local", started_at: null } };
    }
    if (path === "/model-ops/stats") return { by_model: {}, source: "local", started_at: null };
    throw new Error(`unexpected ${path}`);
  });
}

beforeEach(() => {
  mockGet();
  vi.mocked(adminSend).mockResolvedValue({});
});
afterEach(() => {
  cleanup();
  vi.clearAllMocks();
});

describe("PricingPage", () => {
  test("渲染服务商卡片 + 模型行", async () => {
    render(<PricingPage />);
    expect(await screen.findByText("DeepSeek")).toBeTruthy();
    expect(screen.getByText("gpt-5.6")).toBeTruthy();
  });

  test("健康三态切换带确认 → PUT provider 只发 health_mode", async () => {
    render(<PricingPage />);
    await screen.findByText("DeepSeek");
    fireEvent.click(screen.getByRole("button", { name: "强制降级" }));
    // 确认弹窗
    expect(await screen.findByText(/降级策略改为/)).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "确定" }));
    await waitFor(() => {
      expect(vi.mocked(adminSend)).toHaveBeenCalledWith("PUT", "/providers/deepseek", {
        health_mode: "forced_degraded",
      });
    });
  });

  test("改价格 → 确认门 → PATCH 带 if_match_lock_version", async () => {
    render(<PricingPage />);
    await screen.findByText("gpt-5.6");
    const rowEl = screen.getByText("gpt-5.6").closest("tr") as HTMLElement;
    const priceInput = within(rowEl).getByDisplayValue("100");
    fireEvent.change(priceInput, { target: { value: "150" } });
    fireEvent.click(within(rowEl).getByRole("button", { name: "保存" }));
    // 价格确认门（展示折合 ¥X.XX / 百万 Token 白话换算）
    expect(await screen.findByText(/确认价格改动/)).toBeTruthy();
    expect(screen.getAllByText("折合 ¥1.50 / 百万 Token").length).toBeGreaterThanOrEqual(1);
    fireEvent.click(screen.getByRole("button", { name: "确认保存" }));
    await waitFor(() => {
      expect(vi.mocked(adminSend)).toHaveBeenCalledWith(
        "PATCH",
        "/pricing/gpt-5.6",
        expect.objectContaining({ input_per_mtok: 150, if_match_lock_version: 5 }),
      );
    });
  });

  test("支持按模型名/ID/服务商快速搜索与可见性快捷胶囊过滤，且补丁弹窗提示白话化", async () => {
    const adminOnlyModel = {
      ...model,
      model_id: "claude-admin-preview",
      display_name: "Claude Admin",
      visibility: "admin",
      provider: { id: "anthropic" },
    };
    const disabledModel = {
      ...model,
      model_id: "legacy-off",
      display_name: "Legacy Model",
      enabled: false,
      provider: { id: "legacy" },
    };
    vi.mocked(adminGet).mockImplementation(async (path: string) => {
      if (path === "/model-ops") {
        return {
          models: [model, adminOnlyModel, disabledModel],
          providers: [provider],
          stats: { source: "local", started_at: null },
        };
      }
      if (path === "/model-ops/stats") return { by_model: {}, source: "local", started_at: null };
      throw new Error(`unexpected ${path}`);
    });

    render(<PricingPage />);
    expect(await screen.findByText("gpt-5.6")).toBeTruthy();
    expect(screen.getByText("claude-admin-preview")).toBeTruthy();
    expect(screen.getByText("legacy-off")).toBeTruthy();
    // 行内默认展示人民币白话折算
    expect(screen.getAllByText("折合 ¥1.00 / 百万 Token").length).toBeGreaterThanOrEqual(1);

    // 可见性快捷胶囊筛选（限定在快捷筛选组内，区分行内可见性下拉）
    const visGroup = screen.getByRole("group", { name: "模型可见性快捷筛选" });
    fireEvent.click(within(visGroup).getByRole("button", { name: "仅管理员可见" }));
    expect(screen.queryByText("gpt-5.6")).toBeNull();
    expect(screen.getByText("claude-admin-preview")).toBeTruthy();

    fireEvent.click(within(visGroup).getByRole("button", { name: "已停用" }));
    expect(screen.queryByText("claude-admin-preview")).toBeNull();
    expect(screen.getByText("legacy-off")).toBeTruthy();

    fireEvent.click(within(visGroup).getByRole("button", { name: "全部模型" }));
    // 快速搜索按服务商或模型名过滤（SearchInput 内部走 setTimeout 回传）
    const search = screen.getByPlaceholderText("搜索模型名称、ID 或服务商…");
    fireEvent.change(search, { target: { value: "codex" } });
    await waitFor(() => expect(screen.queryByText("legacy-off")).toBeNull());
    expect(screen.getByText("gpt-5.6")).toBeTruthy();

    // 打开补丁弹窗，确认「新开启的对话」白话说明且无裸字段名
    const rowEl = screen.getByText("gpt-5.6").closest("tr") as HTMLElement;
    fireEvent.click(within(rowEl).getByRole("button", { name: "补丁" }));
    expect(await screen.findByText("新开启的对话")).toBeTruthy();
    expect(screen.queryByText(/新 spawn/)).toBeNull();
    expect(screen.queryByText(/extra_system_prompt/)).toBeNull();
  });

  test("顶部展示 4 格摘要，服务商配置默认收起按需展开，改价行标脏态", async () => {
    render(<PricingPage />);
    expect(await screen.findByText("服务商健康")).toBeTruthy();
    expect(screen.getByText("公开可用模型")).toBeTruthy();
    // 出口徽标中文化
    expect(screen.getByText("代理")).toBeTruthy();
    // 服务商低频配置默认折叠，点击「配置」展开
    expect(screen.queryByPlaceholderText("空=不限")).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: /配置/ }));
    expect(screen.getByPlaceholderText("空=不限")).toBeTruthy();

    // 改价后整行标脏态
    const rowEl = screen.getByText("gpt-5.6").closest("tr") as HTMLElement;
    expect(rowEl.getAttribute("data-dirty")).toBeNull();
    fireEvent.change(within(rowEl).getByDisplayValue("100"), { target: { value: "120" } });
    expect(rowEl.getAttribute("data-dirty")).toBe("true");
  });
});
