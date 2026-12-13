import "@testing-library/jest-dom/vitest";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { resetDesktopReleaseCacheForTest } from "../../hooks/useDesktopRelease";
import { api, type DesktopDevicesResponse, type DesktopReleaseLatest } from "../../lib/api";
import { createMemoryAuthSession } from "../../lib/authSession";
import { DesktopDevicesSection } from "./DesktopDevicesSection";

const auth = createMemoryAuthSession(() => {}, "tok-settings-desktop");

const CONFIGURED_RELEASE: DesktopReleaseLatest = {
  version: "0.5.0",
  configured: true,
  releasePageUrl: "https://github.com/dream-star-end/openclaude/releases/latest",
  publishedAt: "2026-12-13T12:00:00.000Z",
  notes: "新增原生登录接力与一键切换云端模式。",
  platforms: {
    "win32-x64": {
      url: "https://downloads.congjianai.com/Clarvy-Setup-0.5.0-x64.exe",
      fileName: "Clarvy-Setup-0.5.0-x64.exe",
      sha256: "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef",
      size: 92_500_000,
      signed: true,
    },
  },
};

const ACTIVE_DEVICES: DesktopDevicesResponse = {
  local_mode_available: true,
  kill_switch: false,
  active_routing_mode: "desktop",
  devices: [
    {
      id: "dev-win-1",
      public_name: "DESKTOP-STUDIO",
      platform: "windows",
      online: true,
      routing_mode: "desktop",
      cert_expires_at: "2027-12-13T00:00:00.000Z",
      last_enrolled_at: "2026-12-10T08:00:00.000Z",
      last_seen_at: "2026-12-13T18:55:00.000Z",
    },
  ],
};

const originalUserAgent = navigator.userAgent;

beforeEach(() => {
  resetDesktopReleaseCacheForTest();
});

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  resetDesktopReleaseCacheForTest();
  Object.defineProperty(navigator, "userAgent", {
    value: originalUserAgent,
    configurable: true,
  });
});

describe("DesktopDevicesSection", () => {
  test("展示直连下载卡、SHA-256 一键复制、设备在线状态、云端/本地模式切换与二次确认解绑", async () => {
    vi.spyOn(api, "getDesktopReleaseLatest").mockResolvedValue(CONFIGURED_RELEASE);
    const getDevicesSpy = vi
      .spyOn(api, "getDesktopDevices")
      .mockResolvedValueOnce(ACTIVE_DEVICES)
      .mockResolvedValueOnce({
        local_mode_available: true,
        kill_switch: false,
        active_routing_mode: "cloud",
        devices: [],
      });
    const setModeSpy = vi
      .spyOn(api, "setDesktopRoutingMode")
      .mockResolvedValue({ ok: true, mode: "cloud", has_device: true, device_id: "dev-win-1" });
    const revokeSpy = vi
      .spyOn(api, "revokeDesktopDevice")
      .mockResolvedValue({ revoked: true, device_id: "dev-win-1" });
    const writeText = vi.fn().mockResolvedValue(undefined);
    Object.defineProperty(navigator, "clipboard", {
      value: { writeText },
      configurable: true,
    });

    render(<DesktopDevicesSection auth={auth} />);

    // 下载卡直链与文件元信息
    const cta = await screen.findByTestId("desktop-download-cta");
    expect(cta).toHaveAttribute(
      "href",
      "https://downloads.congjianai.com/Clarvy-Setup-0.5.0-x64.exe",
    );
    expect(cta).toHaveAttribute("download", "Clarvy-Setup-0.5.0-x64.exe");
    expect(screen.getByText("Clarvy-Setup-0.5.0-x64.exe")).toBeInTheDocument();
    expect(screen.getByText("v0.5.0")).toBeInTheDocument();

    // SHA-256 一键复制
    fireEvent.click(screen.getByRole("button", { name: /复制校验码/ }));
    await waitFor(() =>
      expect(writeText).toHaveBeenCalledWith(CONFIGURED_RELEASE.platforms["win32-x64"].sha256),
    );
    expect(await screen.findByText("已复制")).toBeInTheDocument();

    // 设备卡与在线态
    expect(await screen.findByTestId("desktop-devices-card")).toBeInTheDocument();
    expect(screen.getByText("DESKTOP-STUDIO")).toBeInTheDocument();
    expect(screen.getByTestId("desktop-device-status-dev-win-1")).toHaveTextContent("在线");

    // 切换运行模式到云端容器
    fireEvent.click(screen.getByRole("radio", { name: "云端容器" }));
    await waitFor(() => expect(setModeSpy).toHaveBeenCalledWith(auth, "cloud"));
    expect(await screen.findByRole("status")).toHaveTextContent("已切换至云端容器模式");

    // 点击解绑设备 → 弹出二次确认 → 确认后调 revoke 并刷新列表
    fireEvent.click(screen.getByRole("button", { name: /解绑设备/ }));
    const confirmBtn = await screen.findByRole("button", { name: "确认解绑" });
    fireEvent.click(confirmBtn);

    await waitFor(() => expect(revokeSpy).toHaveBeenCalledWith(auth, "dev-win-1"));
    await waitFor(() => expect(getDevicesSpy).toHaveBeenCalledTimes(2));
    expect(await screen.findByTestId("desktop-devices-empty")).toBeInTheDocument();
  });

  test("未配置直链时回退到 releasePageUrl（绝无死链），且在桌面 UA 下显示正在桌面端运行徽章", async () => {
    Object.defineProperty(navigator, "userAgent", {
      value: "Mozilla/5.0 ClarvyDesktop/0.5.0 Electron/43.0.0 Chrome/136.0.0.0",
      configurable: true,
    });
    vi.spyOn(api, "getDesktopReleaseLatest").mockResolvedValue({
      ...CONFIGURED_RELEASE,
      configured: false,
      platforms: {
        "win32-x64": {
          url: null,
          fileName: "Clarvy-Setup-0.5.0-x64.exe",
          sha256: null,
          size: null,
          signed: false,
        },
      },
    });
    vi.spyOn(api, "getDesktopDevices").mockResolvedValue({
      local_mode_available: false,
      kill_switch: false,
      active_routing_mode: "cloud",
      devices: [],
    });

    render(<DesktopDevicesSection auth={auth} />);

    expect(screen.getByTestId("desktop-running-badge")).toHaveTextContent("当前正在从简桌面端运行");
    const cta = await screen.findByTestId("desktop-download-cta");
    expect(cta).toHaveAttribute(
      "href",
      "https://github.com/dream-star-end/openclaude/releases/latest",
    );
    expect(cta).toHaveAttribute("target", "_blank");
    expect(screen.getByText(/前往官方发布页获取最新安装包/)).toBeInTheDocument();
    expect(screen.queryByTestId("desktop-devices-card")).not.toBeInTheDocument();
  });

  test("kill_switch 开启时展示维护告警并禁用本地电脑切换项", async () => {
    vi.spyOn(api, "getDesktopReleaseLatest").mockResolvedValue(CONFIGURED_RELEASE);
    vi.spyOn(api, "getDesktopDevices").mockResolvedValue({
      ...ACTIVE_DEVICES,
      kill_switch: true,
      active_routing_mode: "cloud",
    });

    render(<DesktopDevicesSection auth={auth} />);

    expect(await screen.findByTestId("desktop-killswitch-alert")).toBeInTheDocument();
    expect(screen.getByRole("radio", { name: "本地电脑" })).toBeDisabled();
  });
});
