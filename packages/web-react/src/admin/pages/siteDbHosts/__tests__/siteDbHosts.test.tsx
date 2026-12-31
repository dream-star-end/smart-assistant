import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { ToastProvider, TooltipProvider } from "../../../../components/ui";

const adminGet = vi.fn();
const adminSend = vi.fn();
vi.mock("../../../lib/adminApi", async () => {
  const actual =
    await vi.importActual<typeof import("../../../lib/adminApi")>("../../../lib/adminApi");
  return {
    ...actual,
    adminGet: (...a: unknown[]) => adminGet(...a),
    adminSend: (...a: unknown[]) => adminSend(...a),
  };
});

import SiteDbHostsPage from "../index";
import type { SiteDbHostRow } from "../types";

const HOSTS: SiteDbHostRow[] = [
  {
    id: "db-1",
    name: "hk-db-01",
    region: "hk",
    agentUrl: "https://10.0.0.1:18990",
    hasTlsCert: true,
    sshHost: "10.0.0.1",
    sshPort: 22,
    status: "ready",
    maxDatabases: 100,
    activeDatabases: 12,
    totalSiteDbBytes: 1024 * 1024 * 512,
    diskTotalBytes: 100 * 1024 ** 3,
    diskUsedBytes: 30 * 1024 ** 3,
    diskAvailBytes: 70 * 1024 ** 3,
    pgVersion: "PostgreSQL 16",
    pgOk: true,
    pgbouncerOk: true,
    lastHealthAt: "2026-07-10T00:00:00Z",
    lastHealthError: null,
    lastBackupAt: "2026-07-10T00:00:00Z",
    lastBackupOk: true,
    backupRemoteConfigured: true,
    expiresAt: null,
    note: "香港主库",
    createdAt: "2026-07-01T00:00:00Z",
    updatedAt: "2026-07-10T00:00:00Z",
  },
  {
    id: "db-2",
    name: "sg-db-02",
    region: "sg",
    agentUrl: "https://10.0.0.2:18990",
    hasTlsCert: true,
    sshHost: "10.0.0.2",
    sshPort: 22,
    status: "draining",
    maxDatabases: 80,
    activeDatabases: 0,
    totalSiteDbBytes: 0,
    diskTotalBytes: 100 * 1024 ** 3,
    diskUsedBytes: 10 * 1024 ** 3,
    diskAvailBytes: 90 * 1024 ** 3,
    pgVersion: "PostgreSQL 16",
    pgOk: true,
    pgbouncerOk: false,
    lastHealthAt: "2026-07-10T00:00:00Z",
    lastHealthError: "pgbouncer unreachable",
    lastBackupAt: null,
    lastBackupOk: null,
    backupRemoteConfigured: false,
    expiresAt: null,
    note: null,
    createdAt: "2026-07-01T00:00:00Z",
    updatedAt: "2026-07-10T00:00:00Z",
  },
];

function renderPage() {
  return render(
    <ToastProvider>
      <TooltipProvider>
        <SiteDbHostsPage />
      </TooltipProvider>
    </ToastProvider>,
  );
}

beforeEach(() => {
  adminGet.mockReset();
  adminSend.mockReset();
  adminGet.mockResolvedValue({ hosts: HOSTS });
  adminSend.mockResolvedValue({ ok: true });
});

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

describe("SiteDbHostsPage", () => {
  test("说明迁移的维护窗口和原库保留策略，不承诺自动回滚", async () => {
    renderPage();
    await screen.findByText("hk-db-01");
    adminGet.mockResolvedValueOnce({ databases: [] });
    fireEvent.click(screen.getAllByRole("button", { name: /站点库 .*迁移/ })[0]);
    const dialog = await screen.findByRole("dialog");
    expect(within(dialog).getByText(/切换后原库保留为只读/)).toBeTruthy();
    expect(within(dialog).queryByText(/自动清理旧库|自动回滚/)).toBeNull();
  });

  test("渲染 KPI、Atelier 节点卡与轻量 FilterBar 搜索筛选", async () => {
    renderPage();
    expect(await screen.findByText("hk-db-01")).toBeTruthy();
    expect(screen.getByText("sg-db-02")).toBeTruthy();
    expect(screen.getByText("节点总数")).toBeTruthy();
    expect(screen.getByText(/探活异常：pgbouncer unreachable/)).toBeTruthy();

    // 按节点名/地址搜索
    const search = screen.getByPlaceholderText("搜索节点名、地址或地区…");
    fireEvent.change(search, { target: { value: "10.0.0.2" } });
    fireEvent.keyDown(search, { key: "Enter" });
    await waitFor(() => expect(screen.queryByText("hk-db-01")).toBeNull());
    expect(screen.getByText("sg-db-02")).toBeTruthy();

    fireEvent.click(screen.getByRole("button", { name: /重置筛选/ }));
    expect(await screen.findByText("hk-db-01")).toBeTruthy();
  });

  test("空态展示共享 EmptyState 引导", async () => {
    adminGet.mockResolvedValue({ hosts: [] });
    renderPage();
    expect(await screen.findByText("尚未登记任何站点数据库节点")).toBeTruthy();
  });

  test("支持实时探活、排空/备份二次确认与排空空节点移除确认", async () => {
    renderPage();
    await screen.findByText("hk-db-01");
    // POST 被调用并不代表请求已结束；同节点的操作按钮要等 busyId 清除才能点击。
    let finishProbe!: () => void;
    adminSend.mockImplementationOnce(() => new Promise<void>((resolve) => {
      finishProbe = resolve;
    }));
    fireEvent.click(screen.getAllByRole("button", { name: "探活" })[0]);
    await waitFor(() =>
      expect(adminSend).toHaveBeenCalledWith("POST", "/v3/site-db-hosts/db-1/probe", {}),
    );
    expect(screen.getByRole("button", { name: "排空" }).hasAttribute("disabled")).toBe(true);
    finishProbe();

    // 排空二次确认
    await waitFor(() =>
      expect(screen.getByRole("button", { name: "排空" }).hasAttribute("disabled")).toBe(false),
    );
    fireEvent.click(screen.getByRole("button", { name: "排空" }));
    const drainDialog = await screen.findByRole("dialog");
    expect(within(drainDialog).getByText("排空数据库节点 hk-db-01？")).toBeTruthy();
    fireEvent.click(within(drainDialog).getByRole("button", { name: "确认排空" }));
    await waitFor(() =>
      expect(adminSend).toHaveBeenCalledWith("POST", "/v3/site-db-hosts/db-1/drain", {}),
    );

    // 立即备份二次确认
    await waitFor(() => {
      expect(screen.queryByRole("dialog")).toBeNull();
      expect(screen.getAllByRole("button", { name: "立即备份" })[0].hasAttribute("disabled")).toBe(false);
    });
    fireEvent.click(screen.getAllByRole("button", { name: "立即备份" })[0]);
    const backupDialog = await screen.findByRole("dialog");
    expect(within(backupDialog).getByText("立即备份数据库节点 hk-db-01？")).toBeTruthy();
    fireEvent.click(within(backupDialog).getByRole("button", { name: "开始备份" }));
    await waitFor(() =>
      expect(adminSend).toHaveBeenCalledWith("POST", "/v3/site-db-hosts/db-1/backup", {}),
    );

    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    fireEvent.click(screen.getByRole("button", { name: "移除" }));
    const dialog = await screen.findByRole("dialog");
    expect(within(dialog).getByText("移除数据库节点 sg-db-02？")).toBeTruthy();
    fireEvent.click(within(dialog).getByRole("button", { name: "确认移除" }));
    await waitFor(() =>
      expect(adminSend).toHaveBeenCalledWith("POST", "/v3/site-db-hosts/db-2/remove", {}),
    );
  });
});
