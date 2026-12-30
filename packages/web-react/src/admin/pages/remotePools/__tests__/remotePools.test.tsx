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

  test("渲染 macOS (darwin) 节点标签、补全状态枚举、展示 last_error，并支持按系统筛选与通用探测提示", async () => {
    adminGet.mockResolvedValue({
      ...MOCK_DATA,
      nodes: [
        ...MOCK_DATA.nodes,
        {
          id: "node-mac-1",
          label: "mac-studio-us",
          ssh_host: "100.64.0.8",
          ssh_port: 22,
          ssh_user: "alice",
          host_key_fp: "SHA256:macfp",
          key_id: "k2",
          controller_sha256: "abc123",
          mux_cap_slots: 8,
          max_hot_slots: 4,
          max_active_slots: 2,
          status: "pending_verify",
          health_score: 80,
          rtt_ms_p50: 35,
          rtt_ms_p95: 60,
          last_probe_at: new Date().toISOString(),
          last_error: "SSH 探测失败：Keychain 已锁定，请先解锁登录钥匙串",
          install_command: "echo mac-install",
          node_os: "darwin" as const,
          home_dir: "/Users/alice",
          python_path: "/opt/homebrew/bin/python3",
        },
      ],
    });

    renderPage(<RemotePoolsPage />);
    expect(await screen.findByText("mac-studio-us")).toBeTruthy();
    expect(screen.getByText("macOS")).toBeTruthy();
    expect(screen.getByText("Linux")).toBeTruthy();
    expect(screen.getByText("待验证")).toBeTruthy();
    expect(screen.getByText("SSH 探测失败：Keychain 已锁定，请先解锁登录钥匙串")).toBeTruthy();

    // 按 node_os 搜索过滤（macos / darwin / linux）
    const searchInput = screen.getByPlaceholderText("搜索节点、账号、底座、模型或会话…");
    fireEvent.change(searchInput, { target: { value: "macos" } });
    await waitFor(() => expect(screen.queryByText("cc5-us-1")).toBeNull());
    expect(screen.getByText("mac-studio-us")).toBeTruthy();

    fireEvent.change(searchInput, { target: { value: "darwin" } });
    expect(screen.getByText("mac-studio-us")).toBeTruthy();

    fireEvent.change(searchInput, { target: { value: "linux" } });
    await waitFor(() => expect(screen.queryByText("mac-studio-us")).toBeNull());
    expect(screen.getByText("cc5-us-1")).toBeTruthy();

    // 探测成功 Toast 使用通用准确文案
    fireEvent.click(screen.getByRole("button", { name: /自动探测底座与模型/ }));
    expect(await screen.findByText("已完成节点 cc5-us-1 探测")).toBeTruthy();
  });

  test("添加远端底座节点弹窗切换至 macOS 时自动清空默认 box 用户名，并正确提交 node_os、python_path 与 home_dir", async () => {
    renderPage(<RemotePoolsPage />);
    await screen.findByText("alice@example.com");

    fireEvent.click(screen.getByRole("button", { name: /添加远端节点/ }));
    expect(await screen.findByText("添加远端底座节点")).toBeTruthy();

    const userField = screen.getByLabelText("SSH 用户名") as HTMLInputElement;
    expect(userField.value).toBe("box");

    // 切换到 macOS
    fireEvent.click(screen.getByRole("radio", { name: "macOS" }));
    expect(userField.value).toBe("");
    expect(userField.placeholder).toBe("例如 alice");
    expect(screen.getByText(/远程登录/)).toBeTruthy();

    fireEvent.change(screen.getByLabelText("节点名称"), { target: { value: "mac-mini-m4" } });
    fireEvent.change(screen.getByLabelText("SSH 主机 (IP / 域名)"), { target: { value: "100.64.1.20" } });
    fireEvent.change(userField, { target: { value: "alice" } });
    fireEvent.change(screen.getByLabelText("Python 3 路径（选填）"), {
      target: { value: "/usr/local/bin/python3" },
    });
    fireEvent.change(screen.getByLabelText("用户目录（选填）"), {
      target: { value: "/Users/alice" },
    });

    fireEvent.click(screen.getByRole("button", { name: "确认添加" }));

    await waitFor(() =>
      expect(adminSend).toHaveBeenCalledWith("POST", "/api/admin/remote-pool/nodes", {
        label: "mac-mini-m4",
        ssh_host: "100.64.1.20",
        ssh_port: 22,
        ssh_user: "alice",
        host_key_fp: "",
        node_os: "darwin",
        python_path: "/usr/local/bin/python3",
        home_dir: "/Users/alice",
      }),
    );
  });
});
