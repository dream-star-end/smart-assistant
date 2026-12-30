import type { AdminConfigCatalogItem, ExperienceBudgetRow, ExperienceBudgetSnapshot } from "@openclaude/protocol/browser";
import { cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { afterEach, describe, expect, test, vi } from "vitest";
import { ToastProvider, TooltipProvider } from "../../../../components/ui";
import SettingsPage from "../index";

const { adminGet, adminSend } = vi.hoisted(() => ({
  adminGet: vi.fn(),
  adminSend: vi.fn(),
}));

vi.mock("../../../lib/adminApi", () => ({
  adminGet,
  adminSend,
  ApiError: class ApiError extends Error {},
  apiErrorMessage: (err: unknown, fallback: string) => err instanceof Error ? err.message : fallback,
}));

const path = "/config-registry?view=budgets";
const config: AdminConfigCatalogItem = {
  id: "threads",
  settingKey: "threads",
  envKey: "THREAD_LIMIT",
  tier: "L2",
  riskTier: "T0",
  sensitivity: "internal",
  owner: "gateway",
  domain: "Concurrency",
  description: "worker count",
  effectiveValue: 8,
  configured: true,
  provenance: "db_override",
  redacted: false,
  updatedAt: null,
  updatedBy: null,
  epoch: "41",
};

const row: ExperienceBudgetRow = {
  id: "threads",
  label: "并发任务",
  group: "工作队列",
  scope: "gateway",
  description: "同时处理的任务数",
  unit: "个",
  min: 1,
  max: 20,
  recommended: 12,
  defaultValue: 6,
  target: 8,
  observed: 5,
  status: "drift",
  activation: "下一轮使用",
  editable: true,
  config,
};

const readOnly: ExperienceBudgetRow = {
  id: "draft.bytes",
  label: "输入草稿",
  group: "输入与草稿",
  scope: "web",
  description: "草稿保存范围",
  unit: "B",
  defaultValue: 20480,
  target: 20480,
  observed: null,
  status: "declared",
  activation: "客户端内置",
  editable: false,
  config: null,
};

const snapshot: ExperienceBudgetSnapshot = {
  generatedAt: "2026-12-30T00:00:30.000Z",
  epoch: "42",
  rows: [row, readOnly],
  observation: { observedAt: "2026-12-30T00:00:00.000Z", epoch: "41", revision: "runtime-r1" },
  limitHitsTop: [{ limitId: row.id, category: "worker", hits: 4, actionTaken: "backpressure" }],
};

const diff = {
  key: "threads", tier: "L2", riskTier: "T0",
  before: 8, after: 12,
  provenanceBefore: "db_override", provenanceAfter: "db_override",
  affectedScopes: ["container"], warnings: [],
};

function renderPage(data: unknown = snapshot) {
  adminGet.mockImplementation(async (url: string) => {
    if (url === "/settings") return { rows: [] };
    if (url === path) return data;
    throw new Error("unexpected GET");
  });
  render(<ToastProvider><TooltipProvider><SettingsPage /></TooltipProvider></ToastProvider>);
  expect(adminGet).not.toHaveBeenCalledWith(path, undefined, expect.anything());
  fireEvent.click(screen.getByRole("tab", { name: "体验与资源预算中心" }));
}

afterEach(() => {
  cleanup();
  vi.resetAllMocks();
});

describe("体验与资源预算中心", () => {
  test("按需读取目标和观测，区别版本偏差、内置项和计数，支持搜索与筛选", async () => {
    renderPage();
    expect(await screen.findByText("与目标不同")).toBeTruthy();
    expect(screen.getByText(/容器配置 #41 · 版本不同/)).toBeTruthy();
    expect(screen.getByText("6 个")).toBeTruthy();
    expect(screen.getByText("8 个")).toBeTruthy();
    expect(screen.getByText("5 个")).toBeTruthy();
    expect(screen.getByText("不适用")).toBeTruthy();
    expect(screen.getByText("4 次")).toBeTruthy();
    expect(screen.getAllByText("20 KiB")).toHaveLength(2);
    expect(screen.queryByRole("button", { name: "调整输入草稿" })).toBeNull();

    fireEvent.click(screen.getByRole("button", { name: /观测偏差/ }));
    expect(screen.queryByText("输入草稿")).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: /重置筛选/ }));
    expect(screen.getByText("输入草稿")).toBeTruthy();
    const search = screen.getByPlaceholderText("搜索名称、说明或配置键");
    fireEvent.change(search, { target: { value: "thread_limit" } });
    fireEvent.keyDown(search, { key: "Enter" });
    expect(screen.queryByText("输入草稿")).toBeNull();
    expect(screen.getByRole("button", { name: "调整并发任务" })).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "刷新预算" }));
    await screen.findByRole("button", { name: "调整并发任务" });
    expect(screen.queryByText("输入草稿")).toBeNull();
    expect(adminSend).not.toHaveBeenCalled();
  });

  test("无观测时明确未知，不给只读项写入口，缺少统计不影响明细", async () => {
    renderPage({
      ...snapshot,
      observation: null,
      rows: [{ ...row, status: "unknown", observed: null, editable: false }, readOnly],
      limitHitsTop: null,
    });
    expect(await screen.findByText("暂无本人容器的有效样本")).toBeTruthy();
    expect(screen.getByText(/近期触发统计不可用/)).toBeTruthy();
    expect(screen.getByText("未知")).toBeTruthy();
    expect(screen.queryByText("与目标一致")).toBeNull();
    expect(screen.queryByRole("button", { name: "调整并发任务" })).toBeNull();
    expect(screen.queryByRole("button", { name: "回滚并发任务" })).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: /缺少观测/ }));
    expect(screen.queryByText("输入草稿")).toBeNull();
    expect(screen.getByText("未知")).toBeTruthy();
  });

  test.each([
    { ...row, status: "unrecognized" },
    { ...row, config: { ...config, tier: "L0" } },
    { ...row, config: { ...config, redacted: true } },
    { ...row, config: { ...config, envKey: "DATABASE_URL" } },
  ])("未识别或敏感快照不展示数值与调整入口 %#", async invalid => {
    renderPage({ ...snapshot, rows: [invalid] });
    await screen.findByText(/无法核实的条目/);
    expect(screen.queryByText("8 个")).toBeNull();
    expect(screen.queryByRole("button", { name: "调整并发任务" })).toBeNull();
  });

  test("宽松建议仅填值，必须完成精确预览；改值后预览失效，保存携带快照版本", async () => {
    renderPage();
    fireEvent.click(await screen.findByRole("button", { name: "调整并发任务" }));
    const dialog = within(await screen.findByRole("dialog"));
    const input = dialog.getByRole("spinbutton");
    const save = dialog.getByRole("button", { name: "确认保存" }) as HTMLButtonElement;
    const preview = dialog.getByRole("button", { name: "预览 Diff" }) as HTMLButtonElement;
    fireEvent.change(input, { target: { value: "21" } });
    expect(preview.disabled).toBe(true);
    fireEvent.click(dialog.getByRole("button", { name: /填入宽松建议/ }));
    expect(save.disabled).toBe(true);
    expect(adminSend).not.toHaveBeenCalled();
    adminSend.mockResolvedValueOnce({ preview: diff });
    fireEvent.click(preview);
    await dialog.findByTestId("config-diff-preview");
    expect(adminSend).toHaveBeenCalledWith("POST", "/settings/threads/preview", { value: 12, expectedEpoch: "42" });
    expect(save.disabled).toBe(false);
    fireEvent.change(input, { target: { value: "11" } });
    expect(save.disabled).toBe(true);
    expect(dialog.queryByTestId("config-diff-preview")).toBeNull();

    adminSend.mockResolvedValueOnce({ preview: { ...diff, after: 11 } }).mockResolvedValueOnce({});
    fireEvent.click(preview);
    await dialog.findByTestId("config-diff-preview");
    fireEvent.click(save);
    expect(adminSend).toHaveBeenCalledWith("PUT", "/settings/threads",
      { value: 11, expectedEpoch: "42", description: config.description });
    await screen.findByText(/已保存，请刷新核对观测值/);
    expect(adminGet.mock.calls.filter(([url]) => url === path)).toHaveLength(2);
  });

  test("拒绝不一致的预览；409 提醒刷新，不自动重放写入", async () => {
    renderPage();
    fireEvent.click(await screen.findByRole("button", { name: "调整并发任务" }));
    const dialog = within(await screen.findByRole("dialog"));
    fireEvent.click(dialog.getByRole("button", { name: /填入宽松建议/ }));
    const preview = dialog.getByRole("button", { name: "预览 Diff" });
    const save = dialog.getByRole("button", { name: "确认保存" }) as HTMLButtonElement;
    adminSend.mockResolvedValueOnce({ preview: { ...diff, before: 9 } });
    fireEvent.click(preview);
    await dialog.findByText(/与当前预算不一致/);
    expect(save.disabled).toBe(true);
    adminSend.mockResolvedValueOnce({ preview: diff })
      .mockRejectedValueOnce(Object.assign(new Error("conflict"), { code: "CONFIG_EPOCH_CONFLICT", status: 409 }));
    fireEvent.click(preview);
    await dialog.findByTestId("config-diff-preview");
    fireEvent.click(save);
    await dialog.findByText(/已被修改/);
    expect(save.disabled).toBe(true);
    expect(adminSend.mock.calls.filter(([method]) => method === "PUT")).toHaveLength(1);
  });

  test("回滚同样受快照版本约束", async () => {
    renderPage();
    fireEvent.click(await screen.findByRole("button", { name: "回滚并发任务" }));
    const dialog = within(await screen.findByRole("dialog"));
    fireEvent.click(dialog.getByLabelText(/恢复默认/));
    adminSend.mockResolvedValueOnce({});
    fireEvent.click(dialog.getByRole("button", { name: "确认回滚" }));
    expect(adminSend).toHaveBeenCalledWith("POST", "/settings/threads/rollback", { mode: "default", expectedEpoch: "42" });
    await screen.findByText(/已恢复默认/);
  });

  test("服务端忽略 view 时不能把旧台账当预算；切出页签取消在途刷新", async () => {
    renderPage({ epoch: "3", items: [config] });
    expect(await screen.findByText(/尚未提供预算快照/)).toBeTruthy();
    expect(screen.queryByText("THREAD_LIMIT")).toBeNull();
    adminGet.mockReturnValueOnce(new Promise(() => {}));
    fireEvent.click(screen.getByRole("button", { name: "刷新预算" }));
    const signal = adminGet.mock.calls.at(-1)?.[2];
    expect(signal.aborted).toBe(false);
    fireEvent.click(screen.getByRole("tab", { name: "系统设置" }));
    expect(signal.aborted).toBe(true);
  });
});
