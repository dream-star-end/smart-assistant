import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";

vi.mock("../../../lib/adminApi", () => ({
  adminGet: vi.fn(),
  adminText: vi.fn(),
  ApiError: class ApiError extends Error {
    status?: number;
  },
}));
vi.mock("chart.js/auto", () => ({ default: class { destroy() {} } }));

import { adminGet, adminText } from "../../../lib/adminApi";
import LedgerPage from "../index";

const row = {
  id: "9001",
  user_id: "1001",
  delta: "1500",
  balance_after: "3000",
  reason: "topup",
  channel: "web",
  model: null,
  memo: "测试备注",
  created_at: "2026-07-01T10:00:00Z",
};

beforeEach(() => {
  window.location.hash = "";
  vi.mocked(adminGet).mockResolvedValue({ rows: [row], next_before: null });
  vi.mocked(adminText).mockResolvedValue("id,delta\n9001,1500\n");
});
afterEach(() => {
  cleanup();
  vi.clearAllMocks();
});

describe("LedgerPage", () => {
  test("首载渲染 KPI + 流水行，甜甜圈默认折叠，用户列支持深链跳转", async () => {
    render(<LedgerPage />);
    expect(await screen.findByText("测试备注")).toBeTruthy();
    // reason 标签与快捷胶囊（中文表头）
    expect(screen.getAllByText("充值").length).toBeGreaterThanOrEqual(1);
    expect(screen.getByText("变动金额")).toBeTruthy();
    expect(screen.getByRole("columnheader", { name: "变动原因" })).toBeTruthy();
    expect(screen.queryByText("流水构成")).toBeNull();
    // KPI 标签
    expect(screen.getByText("总入账")).toBeTruthy();
    expect(vi.mocked(adminGet)).toHaveBeenCalledWith(
      "/ledger",
      expect.objectContaining({ limit: 50 }),
    );

    fireEvent.click(screen.getByRole("button", { name: "#1001" }));
    expect(window.location.hash).toBe("#tab=users&q=1001");
  });

  test("快捷原因胶囊与时间预设即时触发查询", async () => {
    render(<LedgerPage />);
    await screen.findByText("测试备注");
    fireEvent.click(screen.getByRole("button", { name: "管理员调整" }));
    await waitFor(() => {
      expect(vi.mocked(adminGet)).toHaveBeenCalledWith(
        "/ledger",
        expect.objectContaining({ reason: "admin_adjust" }),
      );
    });
    fireEvent.click(screen.getByRole("button", { name: "近 7 天" }));
    await waitFor(() => {
      const lastCall = vi.mocked(adminGet).mock.calls.at(-1)?.[1] as Record<string, unknown>;
      expect(typeof lastCall?.from).toBe("string");
      expect(String(lastCall?.from).length).toBeGreaterThan(0);
    });
  });

  test("user_id 过滤 → 查询按正确参数重拉", async () => {
    render(<LedgerPage />);
    await screen.findByText("测试备注");
    fireEvent.change(screen.getByPlaceholderText("user_id 过滤"), { target: { value: "1001" } });
    fireEvent.click(screen.getByRole("button", { name: "查询" }));
    await waitFor(() => {
      expect(vi.mocked(adminGet)).toHaveBeenCalledWith(
        "/ledger",
        expect.objectContaining({ user_id: "1001" }),
      );
    });
  });

  test("导出 CSV 调用 /ledger.csv 端点", async () => {
    // jsdom 无 createObjectURL / anchor.click —— 桩掉,只验证端点被调用。
    const origCreate = URL.createObjectURL;
    const origRevoke = URL.revokeObjectURL;
    URL.createObjectURL = vi.fn(() => "blob:x");
    URL.revokeObjectURL = vi.fn();
    const clickSpy = vi
      .spyOn(HTMLAnchorElement.prototype, "click")
      .mockImplementation(() => {});

    render(<LedgerPage />);
    await screen.findByText("测试备注");
    fireEvent.click(screen.getByRole("button", { name: "导出 CSV" }));
    await waitFor(() => {
      expect(vi.mocked(adminText)).toHaveBeenCalledWith("/ledger.csv", expect.any(Object));
    });

    clickSpy.mockRestore();
    URL.createObjectURL = origCreate;
    URL.revokeObjectURL = origRevoke;
  });
});
