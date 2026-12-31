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

  test("节点卡片渲染并支持复制 key_id、v4_install_command（macOS 突出提示 --guard-ssh-port 22）及底座 profile.id", async () => {
    const writeText = vi.fn().mockResolvedValue(undefined);
    Object.defineProperty(navigator, "clipboard", {
      value: { writeText },
      configurable: true,
    });

    const v4Cmd =
      "python3 scripts/agent-remote/install-v4-node.py --host 127.0.0.1 --port 22022 --guard-ssh-port 22 --user alice --node-os darwin --key-id key-mac-99";
    const fullProfileId = "a1b2c3d4-e5f6-7890-abcd-ef1234567890";

    adminGet.mockResolvedValue({
      ...MOCK_DATA,
      nodes: [
        {
          ...MOCK_DATA.nodes[0],
          id: "node-mac-v4",
          label: "mac-tunnel-1",
          ssh_host: "127.0.0.1",
          ssh_port: 22022,
          ssh_user: "alice",
          key_id: "key-mac-99",
          node_os: "darwin" as const,
          install_command: "echo manual-pubkey",
          v4_install_command: v4Cmd,
        },
      ],
      profiles: [
        {
          ...MOCK_DATA.profiles[0],
          id: fullProfileId,
          node_id: "node-mac-v4",
          node_label: "mac-tunnel-1",
        },
      ],
    });

    renderPage(<RemotePoolsPage />);
    expect(await screen.findByText("Key ID: key-mac-99")).toBeTruthy();
    expect(screen.getByText("macOS 推荐")).toBeTruthy();
    expect(screen.getByText(/v4 一键安装命令（含探测与执行组件）/)).toBeTruthy();
    expect(screen.getByText(v4Cmd)).toBeTruthy();
    expect(screen.getByText("--guard-ssh-port 22")).toBeTruthy();
    expect(screen.getByText(/无需在 Mac 另起 sshd/)).toBeTruthy();
    expect(screen.getByText("手动公钥部署命令：")).toBeTruthy();

    // 复制 key_id
    fireEvent.click(screen.getByRole("button", { name: "复制 Key ID key-mac-99" }));
    expect(writeText).toHaveBeenCalledWith("key-mac-99");

    // 复制 v4 一键安装命令
    fireEvent.click(screen.getByRole("button", { name: /复制 v4 安装命令/ }));
    expect(writeText).toHaveBeenCalledWith(v4Cmd);

    // 复制手动公钥部署命令
    fireEvent.click(screen.getByRole("button", { name: /复制公钥命令/ }));
    expect(writeText).toHaveBeenCalledWith("echo manual-pubkey");

    // 底座 Profile 短 UUID 展示与完整 ID 复制
    expect(screen.getByText("ID: a1b2c3d4…")).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: `复制底座 ID ${fullProfileId}` }));
    expect(writeText).toHaveBeenCalledWith(fullProfileId);
  });

  test("添加节点返回 initial_probe_status: failed 时如实弹出告警提示，绝不误报完成首次探测", async () => {
    adminSend.mockResolvedValueOnce({
      node: MOCK_DATA.nodes[0],
      initial_probe_status: "failed",
      initial_probe_error: "SSH 探测失败：Permission denied / Keychain 已锁定",
    });

    renderPage(<RemotePoolsPage />);
    await screen.findByText("alice@example.com");

    fireEvent.click(screen.getByRole("button", { name: /添加远端节点/ }));
    expect(await screen.findByText("添加远端底座节点")).toBeTruthy();

    fireEvent.change(screen.getByLabelText("节点名称"), { target: { value: "mac-fail-probe" } });
    fireEvent.change(screen.getByLabelText("SSH 主机 (IP / 域名)"), { target: { value: "10.0.0.99" } });
    fireEvent.change(
      screen.getByPlaceholderText("填写 SSH 密码可免手动贴公钥，首次连接自动完成部署并立即探测"),
      { target: { value: "secret-pwd" } },
    );

    fireEvent.click(screen.getByRole("button", { name: "确认添加" }));

    expect(
      await screen.findByText(
        "节点已添加，但首次探测未通过：SSH 探测失败：Permission denied / Keychain 已锁定，请检查下方节点报错后点击重试探测",
      ),
    ).toBeTruthy();
    expect(screen.queryByText(/完成首次探测/)).toBeNull();
  });

  test("上架模型弹窗识别 verification_probe_models 渲染「验收必选」徽章，并在取消勾选时展示 cutover 提醒条", async () => {
    adminGet.mockResolvedValue({
      ...MOCK_DATA,
      verification_probe_models: {
        cc: "claude-haiku-4-5-remote",
      },
      profiles: [
        {
          ...MOCK_DATA.profiles[0],
          discovered_models: [
            {
              upstream_model_id: "claude-sonnet-4-5",
              display_name: "Claude Sonnet 4.5",
              recommended_remote_slug: "claude-sonnet-4-5-remote",
            },
            {
              upstream_model_id: "claude-haiku-4-5-20251001",
              display_name: "Claude Haiku 4.5",
              recommended_remote_slug: "claude-haiku-4-5-remote",
            },
          ],
        },
      ],
    });

    renderPage(<RemotePoolsPage />);
    await screen.findByText("alice@example.com");

    fireEvent.click(screen.getByRole("button", { name: /勾选模型上架 \(2\)/ }));
    expect(await screen.findByText(/勾选模型上架 — cc5-us-1/)).toBeTruthy();

    // Haiku 命中 verification_probe_models.cc，显示「验收必选」徽章；默认全勾选时不弹警告
    expect(screen.getByText("验收必选")).toBeTruthy();
    expect(screen.queryByText(/切换验收默认校验该模型/)).toBeNull();

    // 仅保留 Sonnet，取消勾选 Haiku -> 弹出醒目 cutover 验收提醒条
    const haikuCheckbox = screen.getByLabelText("Claude Haiku 4.5 远端") as HTMLInputElement;
    expect(haikuCheckbox.checked).toBe(true);
    fireEvent.click(haikuCheckbox);
    expect(haikuCheckbox.checked).toBe(false);

    expect(await screen.findByRole("alert")).toBeTruthy();
    expect(screen.getByText(/未勾选验收模型/)).toBeTruthy();
    expect(screen.getByText(/切换验收默认校验该模型/)).toBeTruthy();

    // 点击提示条内「立即勾选」一键恢复，提醒条随即收起
    fireEvent.click(screen.getByRole("button", { name: "立即勾选" }));
    expect(haikuCheckbox.checked).toBe(true);
    expect(screen.queryByText(/切换验收默认校验该模型/)).toBeNull();
  });
});
