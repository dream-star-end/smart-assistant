import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import type { ReactNode } from "react";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { ToastProvider, TooltipProvider } from "../../../../components/ui";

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
  return {
    ...actual,
    adminGet: (...a: unknown[]) => adminGet(...a),
    adminSend: (...a: unknown[]) => adminSend(...a),
  };
});

import RemotePoolsPage from "../index";

const MOCK_DATA = {
  controller_sha256: "abc123",
  nodes: [
    {
      id: "node-1",
      label: "cc5-us-1",
      ssh_host: "10.0.0.1",
      ssh_port: 22,
      ssh_user: "box",
      host_key_fp: "SHA256:testfp",
      key_id: "k1",
      controller_sha256: "abc123",
      mux_cap_slots: 8,
      max_hot_slots: 4,
      max_active_slots: 2,
      status: "active",
      health_score: 100,
      rtt_ms_p50: 42,
      rtt_ms_p95: 80,
      last_probe_at: new Date().toISOString(),
      last_error: null,
      install_command: "echo test",
    },
  ],
  profiles: [
    {
      id: "prof-1",
      node_id: "node-1",
      node_label: "cc5-us-1",
      engine: "cc" as const,
      profile_name: "default",
      account_hint: "alice@example.com",
      plan_type: "max",
      cli_version: "1.2.3",
      runner_mode: "interactive" as const,
      discovered_models: [
        { upstream_model_id: "claude-opus-4", display_name: "Claude Opus 4" },
      ],
      quota_windows: [{ label: "5小时", usedPct: 35, resetsAt: null }],
      status: "active",
      execution_ready: true,
      last_error: null,
      health_score: 98,
      weight: 1,
      hot_slots: 2,
      active_slots: 1,
      max_hot_slots: 4,
      max_active_slots: 2,
    },
  ],
  offers: [],
  bindings: [
    {
      operation_id: "op1234567890",
      uid: "42",
      session_key: "sess-alpha",
      node_label: "cc5-us-1",
      profile_name: "default",
      engine: "cc",
      canonical_model_id: "claude-opus-4-remote",
      state: "active",
      generation: 2,
      expires_at: new Date(Date.now() + 3600_000).toISOString(),
    },
  ],
};

beforeEach(() => {
  adminGet.mockReset();
  adminSend.mockReset();
  adminGet.mockResolvedValue(MOCK_DATA);
  adminSend.mockResolvedValue({ ok: true });
});
afterEach(cleanup);

describe("RemotePoolsPage", () => {
  test("渲染节点、底座 DataTable、会话绑定与中文化状态，并支持隔离绑定确认", async () => {
    renderPage(<RemotePoolsPage />);
    expect(await screen.findByText("alice@example.com")).toBeTruthy();
    expect(screen.getByText("在线")).toBeTruthy();
    expect(screen.getByText("可用")).toBeTruthy();
    expect(screen.getByText("2/4")).toBeTruthy();
    expect(screen.getByText("第 2 代")).toBeTruthy();
    expect(screen.queryByText("强制销毁")).toBeNull();

    // 隔离绑定按钮与确认框语义一致
    fireEvent.click(screen.getByRole("button", { name: /隔离绑定/ }));
    expect(await screen.findByText("隔离远端会话绑定")).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "确认隔离绑定" }));
    await waitFor(() =>
      expect(adminSend).toHaveBeenCalledWith(
        "POST",
        "/api/admin/remote-pool/bindings/op1234567890/revoke",
        {},
      ),
    );
  });

  test("关键词搜索实时过滤节点与底座", async () => {
    renderPage(<RemotePoolsPage />);
    await screen.findByText("alice@example.com");
    const input = screen.getByPlaceholderText("搜索节点、账号、底座、模型或会话…");
    fireEvent.change(input, { target: { value: "not-found-xyz" } });
    await waitFor(() => expect(screen.queryByText("alice@example.com")).toBeNull());
    expect(screen.getByText("没有匹配的远端底座")).toBeTruthy();
  });
});
