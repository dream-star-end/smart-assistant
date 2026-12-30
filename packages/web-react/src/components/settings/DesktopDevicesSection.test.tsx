import "@testing-library/jest-dom/vitest";
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import {
  EXECUTION_ENV_CHANGED_EVENT,
  resetDesktopExecutionEnvStoreForTest,
} from "../../hooks/useDesktopExecutionEnv";
import { resetDesktopReleaseCacheForTest } from "../../hooks/useDesktopRelease";
import { ApiError, api, type DesktopDevicesResponse, type DesktopReleaseLatest } from "../../lib/api";
import { createMemoryAuthSession } from "../../lib/authSession";
import { DESKTOP_UPDATE_STATE_EVENT } from "../../lib/desktopClientEnv";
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
    "darwin-arm64": {
      url: "https://downloads.congjianai.com/Clarvy-0.5.0-arm64.dmg",
      fileName: "Clarvy-0.5.0-arm64.dmg",
      sha256: "fedcba9876543210fedcba9876543210fedcba9876543210fedcba9876543210",
      size: 104_857_600,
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
      project_roots: [],
    },
  ],
};

const originalUserAgent = navigator.userAgent;

beforeEach(() => {
  resetDesktopReleaseCacheForTest();
  resetDesktopExecutionEnvStoreForTest();
});

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  resetDesktopReleaseCacheForTest();
  resetDesktopExecutionEnvStoreForTest();
  Object.defineProperty(navigator, "userAgent", {
    value: originalUserAgent,
    configurable: true,
  });
});

describe("DesktopDevicesSection", () => {
  test("当前站点与安装包匹配时显示版别，旧地址的安装包不回落到公共下载", async () => {
    const personal = { ...CONFIGURED_RELEASE, edition: "personal" as const, installOrigin: location.origin };
    vi.spyOn(api, "getDesktopDevices").mockResolvedValue(ACTIVE_DEVICES);
    vi.spyOn(api, "getDesktopReleaseLatest").mockResolvedValueOnce(personal)
      .mockResolvedValueOnce({ ...personal, installOrigin: "https://old.example.org" });
    const view = render(<DesktopDevicesSection auth={auth} />);
    expect(await screen.findByText(/默认连接个人版/)).toBeVisible();
    expect(screen.getByTestId("desktop-download-cta")).toHaveAttribute("href", personal.platforms["win32-x64"].url);
    expect(screen.getByRole("button", { name: /复制诊断信息/ })).toBeInTheDocument();
    expect(screen.queryByText(/dev-win-1/)).toBeNull();
    view.unmount();
    resetDesktopReleaseCacheForTest();
    render(<DesktopDevicesSection auth={auth} />);
    expect(await screen.findByText("当前站点暂无匹配的安装包。")).toBeVisible();
    expect(within(screen.getByTestId("desktop-download-card")).queryByRole("link")).toBeNull();
  });

  test("官方站点不暴露商业版黑话与未签名恐吓，校验码折叠进文件校验信息且复制失败仍可手动选取", async () => {
    Object.defineProperty(navigator, "userAgent", { value: "Windows NT 10.0; Win64; x64", configurable: true });
    Object.defineProperty(navigator, "clipboard", {
      value: { writeText: vi.fn().mockRejectedValue(new Error("denied")) }, configurable: true,
    });
    vi.spyOn(api, "getDesktopReleaseLatest").mockResolvedValue({
      ...CONFIGURED_RELEASE,
      edition: "commercial",
      platforms: {
        ...CONFIGURED_RELEASE.platforms,
        "win32-x64": { ...CONFIGURED_RELEASE.platforms["win32-x64"]!, signed: false },
      },
    });
    vi.spyOn(api, "getDesktopDevices").mockResolvedValue(ACTIVE_DEVICES);
    render(<DesktopDevicesSection auth={auth} />);
    expect(await screen.findByText(/直接读写电脑本地文件与项目/)).toBeVisible();
    expect(screen.queryByText("商业版")).toBeNull();
    expect(screen.queryByText("未签名")).toBeNull();
    const windows = within(screen.getByTestId("desktop-download-primary"));
    expect(windows.getByText("推荐")).toBeVisible();
    fireEvent.click(windows.getByText("文件校验信息"));
    fireEvent.click(windows.getByRole("button", { name: "复制校验码" }));
    expect(await windows.findByRole("alert")).toHaveTextContent("手动选中校验码");
    expect(windows.getByTestId("desktop-download-sha256")).toHaveTextContent(CONFIGURED_RELEASE.platforms["win32-x64"].sha256!);
  });

  test("设备满额只禁用新增，保留精确到设备的管理入口", async () => {
    vi.spyOn(api, "getDesktopReleaseLatest").mockResolvedValue(CONFIGURED_RELEASE);
    vi.spyOn(api, "getDesktopDevices")
      .mockResolvedValueOnce({ ...ACTIVE_DEVICES, device_limit: 1 })
      .mockResolvedValue({ ...ACTIVE_DEVICES, devices: [], device_limit: 1 });
    const revoke = vi.spyOn(api, "revokeDesktopDevice").mockResolvedValue({ revoked: true, device_id: "dev-win-1" });
    render(<DesktopDevicesSection auth={auth} />);
    expect(await screen.findByRole("button", { name: "添加电脑" })).toBeDisabled();
    expect(screen.getByText(/要添加新电脑/)).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "移除" }));
    fireEvent.click(await screen.findByRole("button", { name: "确认移除" }));
    await waitFor(() => expect(screen.getByRole("button", { name: "添加电脑" })).toBeEnabled());
    expect(revoke).toHaveBeenCalledWith(auth, "dev-win-1");
    fireEvent.click(screen.getByRole("button", { name: "添加电脑" }));
    expect(screen.getByText(/还可添加 1 台/)).toBeInTheDocument();
  });

  test("网页端展示 Windows/macOS 双平台直连下载、SHA-256 复制、设备在线状态、无运行模式写入口与二次确认解绑", async () => {
    Object.defineProperty(navigator, "userAgent", {
      value: "Mozilla/5.0 (Windows NT 10.0; Win64; x64) Chrome/136.0.0.0",
      configurable: true,
    });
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

    // Windows 访客主推 Windows 安装包，次级展示 macOS arm64
    const cta = await screen.findByTestId("desktop-download-cta");
    expect(cta).toHaveAttribute(
      "href",
      "https://downloads.congjianai.com/Clarvy-Setup-0.5.0-x64.exe",
    );
    expect(cta).toHaveAttribute("download", "Clarvy-Setup-0.5.0-x64.exe");
    expect(screen.getByText("Clarvy-Setup-0.5.0-x64.exe")).toBeInTheDocument();
    expect(screen.getByText("v0.5.0")).toBeInTheDocument();

    const secondaryCta = screen.getByTestId("desktop-download-secondary-cta");
    expect(secondaryCta).toHaveAttribute(
      "href",
      "https://downloads.congjianai.com/Clarvy-0.5.0-arm64.dmg",
    );
    expect(screen.getByTestId("desktop-download-secondary")).toHaveTextContent("macOS");

    // 默认不堆叠校验码和发行说明；按需展开，失败时完整值也能手动复制。
    const summary = screen.getAllByText("文件校验信息")[0]!;
    expect(summary.closest("details")?.open).toBe(false);
    expect(screen.getByText("更新说明").closest("details")?.open).toBe(false);
    fireEvent.click(summary);
    expect(screen.getByTestId("desktop-download-sha256")).toHaveTextContent(CONFIGURED_RELEASE.platforms["win32-x64"].sha256!);
    const copyButtons = screen.getAllByRole("button", { name: /复制校验码/ });
    fireEvent.click(copyButtons[0]!);
    await waitFor(() =>
      expect(writeText).toHaveBeenCalledWith(CONFIGURED_RELEASE.platforms["win32-x64"].sha256),
    );
    expect(await screen.findByText("已复制")).toBeInTheDocument();

    // 设备卡与在线态
    expect(await screen.findByTestId("desktop-devices-card")).toBeInTheDocument();
    expect(screen.getByText("DESKTOP-STUDIO")).toBeInTheDocument();
    expect(screen.getByTestId("desktop-device-status-dev-win-1")).toHaveTextContent("在线");

    expect(screen.getByText(/「＋ → 运行位置」中选择云端或在线的电脑/)).toBeInTheDocument();
    expect(screen.queryByRole("radio")).toBeNull();
    expect(setModeSpy).not.toHaveBeenCalled();

    // 点击移除 → 弹出二次确认 → 确认后调 revoke 并刷新列表
    fireEvent.click(screen.getByRole("button", { name: /移除/ }));
    const confirmBtn = await screen.findByRole("button", { name: "确认移除" });
    fireEvent.click(confirmBtn);

    await waitFor(() => expect(revokeSpy).toHaveBeenCalledWith(auth, "dev-win-1"));
    await waitFor(() => expect(getDevicesSpy).toHaveBeenCalledTimes(2));
    expect(await screen.findByTestId("desktop-devices-empty")).toBeInTheDocument();
  });

  test("macOS 访客在网页端自动主推 macOS arm64，并提供 Windows x64 次级下载", async () => {
    Object.defineProperty(navigator, "userAgent", {
      value: "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) Chrome/136.0.0.0 Safari/537.36",
      configurable: true,
    });
    vi.spyOn(api, "getDesktopReleaseLatest").mockResolvedValue(CONFIGURED_RELEASE);
    vi.spyOn(api, "getDesktopDevices").mockResolvedValue({
      local_mode_available: false,
      kill_switch: false,
      active_routing_mode: "cloud",
      devices: [],
    });

    render(<DesktopDevicesSection auth={auth} />);

    const cta = await screen.findByTestId("desktop-download-cta");
    expect(cta).toHaveAttribute(
      "href",
      "https://downloads.congjianai.com/Clarvy-0.5.0-arm64.dmg",
    );
    expect(cta).toHaveTextContent("下载 macOS 安装包");

    const secondaryCta = screen.getByTestId("desktop-download-secondary-cta");
    expect(secondaryCta).toHaveAttribute(
      "href",
      "https://downloads.congjianai.com/Clarvy-Setup-0.5.0-x64.exe",
    );
    expect(secondaryCta).toHaveTextContent("下载 Windows 安装包");
  });

  test("网页端未配置直链时不前往 GitHub，缺包及断网后可在站内重试", async () => {
    Object.defineProperty(navigator, "userAgent", {
      value: "Mozilla/5.0 (Windows NT 10.0; Win64; x64) Chrome/136.0.0.0",
      configurable: true,
    });
    vi.spyOn(api, "getDesktopReleaseLatest").mockResolvedValueOnce({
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
    }).mockRejectedValueOnce(new Error("offline")).mockResolvedValueOnce(CONFIGURED_RELEASE);
    vi.spyOn(api, "getDesktopDevices").mockResolvedValue({
      local_mode_available: false,
      kill_switch: false,
      active_routing_mode: "cloud",
      devices: [],
    });

    render(<DesktopDevicesSection auth={auth} />);

    expect(await screen.findByText("当前站点暂无匹配的安装包。")).toBeVisible();
    const card = within(screen.getByTestId("desktop-download-card"));
    expect(card.queryByRole("link")).toBeNull();
    fireEvent.click(card.getByRole("button", { name: "重新获取版本" }));
    expect(await card.findByText("无法获取安装包，请检查网络。")).toBeVisible();
    expect(card.queryByRole("link")).toBeNull();
    fireEvent.click(card.getByRole("button", { name: "重新获取版本" }));
    expect(await card.findByTestId("desktop-download-cta")).toHaveAttribute("href", CONFIGURED_RELEASE.platforms["win32-x64"].url);
    expect(screen.queryByTestId("desktop-devices-card")).not.toBeInTheDocument();
  });

  test("桌面端内隐藏下载推广卡，改展示「当前桌面客户端」控制卡并触发原生壳层动作，保留已配对设备卡", async () => {
    Object.defineProperty(navigator, "userAgent", {
      value: "Mozilla/5.0 Electron/43.0.0 ClarvyDesktop/0.5.0 (win32; x64)",
      configurable: true,
    });
    const openSpy = vi.spyOn(window, "open").mockReturnValue(null);
    const releaseSpy = vi
      .spyOn(api, "getDesktopReleaseLatest")
      .mockResolvedValue(CONFIGURED_RELEASE);
    vi.spyOn(api, "getDesktopDevices").mockResolvedValue(ACTIVE_DEVICES);

    render(<DesktopDevicesSection auth={auth} />);

    expect(screen.queryByTestId("desktop-download-card")).toBeNull();
    expect(screen.queryByTestId("desktop-download-cta")).toBeNull();
    expect(screen.queryByTestId("desktop-download-sha256")).toBeNull();
    await waitFor(() => expect(releaseSpy).toHaveBeenCalledTimes(1));
    expect(screen.queryByTestId("desktop-update-available")).toBeNull();
    expect(screen.queryByTestId("desktop-action-inapp-update")).toBeNull();

    expect(screen.getByTestId("desktop-current-client-card")).toBeInTheDocument();
    expect(screen.getByTestId("desktop-running-badge")).toHaveTextContent("桌面版运行中");
    expect(screen.getByTestId("desktop-current-version")).toHaveTextContent("v0.5.0");
    expect(screen.getByTestId("desktop-current-platform")).toHaveTextContent("Windows");

    fireEvent.click(screen.getByTestId("desktop-action-settings"));
    expect(openSpy).toHaveBeenLastCalledWith("/__desktop/settings", "_blank");

    fireEvent.click(screen.getByTestId("desktop-action-local-host"));
    expect(openSpy).toHaveBeenLastCalledWith("/__desktop/local-host", "_blank");

    fireEvent.click(screen.getByTestId("desktop-action-check-update"));
    expect(openSpy).toHaveBeenLastCalledWith("/__desktop/check-update", "_blank");

    const setModeSpy = vi.spyOn(api, "setDesktopRoutingMode").mockResolvedValue({ ok: true, mode: "cloud", has_device: true, device_id: "dev-win-1" });
    // 下方保留已配对设备与运行模式切换
    expect(await screen.findByTestId("desktop-devices-card")).toBeInTheDocument();
    expect(screen.getByText("DESKTOP-STUDIO")).toBeInTheDocument();
    // 切换运行模式到云端容器（标注全部模型 / 仅远程服务池模型，并广播同步事件）
    const envEvents: CustomEvent[] = [];
    const onEnvChange = (e: Event) => envEvents.push(e as CustomEvent);
    window.addEventListener(EXECUTION_ENV_CHANGED_EVENT, onEnvChange);
    try {
      fireEvent.click(screen.getByRole("button", { name: "暂停" }));
      expect(setModeSpy).not.toHaveBeenCalled();
      fireEvent.click(await screen.findByRole("button", { name: "确认暂停" }));
      await waitFor(() => expect(setModeSpy).toHaveBeenCalledWith(auth, "cloud", "dev-win-1"));
      expect(await screen.findByText("「DESKTOP-STUDIO」已暂停。")).toBeInTheDocument();
      expect(envEvents).toHaveLength(1);
      expect(envEvents[0]?.detail).toMatchObject({ mode: "cloud", previousMode: "desktop" });
    } finally {
      window.removeEventListener(EXECUTION_ENV_CHANGED_EVENT, onEnvChange);
    }

  });

  test("两台设备分别操作，只暂停选中的电脑", async () => {
    Object.defineProperty(navigator, "userAgent", {
      value: "Mozilla/5.0 Electron/43.0.0 ClarvyDesktop/0.5.0 (win32; x64)",
      configurable: true,
    });
    vi.spyOn(api, "getDesktopReleaseLatest").mockResolvedValue(CONFIGURED_RELEASE);
    const first = ACTIVE_DEVICES.devices[0]!;
    vi.spyOn(api, "getDesktopDevices").mockResolvedValue({
      ...ACTIVE_DEVICES, devices: [first, { ...first, id: "dev-2", public_name: "书房电脑" }],
    });
    const setMode = vi.spyOn(api, "setDesktopRoutingMode")
      .mockResolvedValue({ ok: true, mode: "cloud", has_device: true, device_id: "dev-2" });
    render(<DesktopDevicesSection auth={auth} />);
    const second = within(await screen.findByTestId("desktop-device-dev-2"));
    fireEvent.click(second.getByText("暂停"));
    fireEvent.click(await screen.findByRole("button", { name: "确认暂停" }));
    expect(await second.findByText("启用")).toBeInTheDocument();
    expect(setMode).toHaveBeenCalledTimes(1);
    expect(setMode).toHaveBeenCalledWith(auth, "cloud", "dev-2");
    expect(within(screen.getByTestId("desktop-device-dev-win-1")).getByText("暂停")).toBeInTheDocument();
  });

  test("旧桌面壳无论是否能直接更新都交给原生更新入口，不打开外部下载页", async () => {
    Object.defineProperty(navigator, "userAgent", {
      value: "Mozilla/5.0 Electron/43.0.0 ClarvyDesktop/0.5.0 (darwin; arm64)",
      configurable: true,
    });
    const openSpy = vi.spyOn(window, "open").mockReturnValue(null);
    vi.spyOn(api, "getDesktopReleaseLatest").mockResolvedValue({
      ...CONFIGURED_RELEASE,
      version: "v0.6.0",
      platforms: {
        ...CONFIGURED_RELEASE.platforms,
        "darwin-arm64": {
          url: "https://downloads.congjianai.com/Clarvy-0.6.0-arm64.dmg",
          fileName: "Clarvy-0.6.0-arm64.dmg",
          sha256: "f".repeat(64),
          size: 104_857_600,
          signed: true,
        },
      },
    });
    vi.spyOn(api, "getDesktopDevices").mockResolvedValue(ACTIVE_DEVICES);

    render(<DesktopDevicesSection auth={auth} />);

    // 尚未收到原生壳的确认时，只查看更新。
    const updateBanner = await screen.findByTestId("desktop-update-available");
    expect(updateBanner).toHaveTextContent("发现新版本 v0.6.0");
    expect(within(updateBanner).queryByRole("link")).toBeNull();
    fireEvent.click(within(updateBanner).getByRole("button", { name: "查看更新" }));
    expect(openSpy).toHaveBeenLastCalledWith("/__desktop/check-update", "_blank");
    expect(screen.queryByTestId("desktop-action-inapp-update")).toBeNull();

    // 桌面主进程确认可更新后，仍只走原生壳。
    act(() => {
      window.dispatchEvent(
        new CustomEvent(DESKTOP_UPDATE_STATE_EVENT, {
          detail: { canDownloadInApp: true, externalOnly: false },
        }),
      );
    });
    const updateBtn = await screen.findByTestId("desktop-action-inapp-update");
    expect(updateBtn).toHaveTextContent("应用内更新");
    fireEvent.click(updateBtn);
    expect(openSpy).toHaveBeenLastCalledWith("/__desktop/check-update", "_blank");

    // 原有按钮文案与动作仍保持可用
    expect(screen.getByTestId("desktop-action-check-update")).toHaveTextContent("检查更新");
    expect(screen.getByTestId("desktop-action-settings")).toHaveTextContent(/桌面版设置/);
    expect(screen.getByTestId("desktop-action-local-host")).toHaveTextContent("本机文件夹设置");
  });

  test("macOS 访客在设置下载卡同时可见 Apple Silicon 与 Intel (darwin-x64) 架构选项", async () => {
    Object.defineProperty(navigator, "userAgent", {
      value: "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 Safari/605.1.15",
      configurable: true,
    });
    vi.spyOn(api, "getDesktopReleaseLatest").mockResolvedValue({
      ...CONFIGURED_RELEASE,
      version: "0.5.3",
      platforms: {
        ...CONFIGURED_RELEASE.platforms,
        "darwin-x64": {
          url: "https://downloads.congjianai.com/Clarvy-0.5.3-x64.dmg",
          fileName: "Clarvy-0.5.3-x64.dmg",
          sha256: "1".repeat(64),
          size: 112_000_000,
          signed: true,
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

    const armCta = await screen.findByTestId("desktop-download-cta");
    expect(armCta).toHaveTextContent("下载 macOS (Apple Silicon) 安装包");
    const intelCta = screen.getByTestId("desktop-download-cta-darwin-x64");
    expect(intelCta).toHaveAttribute(
      "href",
      "https://downloads.congjianai.com/Clarvy-0.5.3-x64.dmg",
    );
    expect(intelCta).toHaveTextContent("下载 macOS (Intel) 安装包");
    expect(screen.getByTestId("desktop-download-secondary-cta")).toHaveTextContent("下载 Windows 安装包");
  });

  test("桌面端识别为当前本机且处于暂停离线态时，允许直接点击「启用此电脑」唤醒而不置灰死锁", async () => {
    Object.defineProperty(navigator, "userAgent", {
      value: "Mozilla/5.0 Electron/43.0.0 ClarvyDesktop/0.5.3 (win32; x64)",
      configurable: true,
    });
    vi.spyOn(api, "getDesktopReleaseLatest").mockResolvedValue(CONFIGURED_RELEASE);
    const thisMachine = {
      ...ACTIVE_DEVICES.devices[0]!,
      id: "dev-this-local",
      public_name: "本机工作站",
      online: false,
      routing_mode: "cloud" as const,
    };
    const otherOffline = {
      ...ACTIVE_DEVICES.devices[0]!,
      id: "dev-other-laptop",
      public_name: "另一台离线电脑",
      online: false,
      routing_mode: "cloud" as const,
    };
    const getDevicesSpy = vi
      .spyOn(api, "getDesktopDevices")
      .mockResolvedValueOnce({
        native_local: {
          version: 1,
          account: "3",
          state: "paused",
          device_id: "dev-this-local",
        },
        local_mode_available: true,
        kill_switch: false,
        active_routing_mode: "cloud",
        devices: [thisMachine, otherOffline],
      })
      .mockResolvedValue({
        native_local: {
          version: 1,
          account: "3",
          state: "starting",
          device_id: "dev-this-local",
        },
        local_mode_available: true,
        kill_switch: false,
        active_routing_mode: "desktop",
        devices: [{ ...thisMachine, routing_mode: "desktop" }, otherOffline],
      });
    const setModeSpy = vi
      .spyOn(api, "setDesktopRoutingMode")
      .mockResolvedValue({ ok: true, mode: "desktop", has_device: true, device_id: "dev-this-local" });

    render(<DesktopDevicesSection auth={auth} />);

    const thisRow = within(await screen.findByTestId("desktop-device-dev-this-local"));
    const otherRow = within(screen.getByTestId("desktop-device-dev-other-laptop"));
    const resumeThisBtn = thisRow.getByRole("button", { name: "启用" });
    const resumeOtherBtn = otherRow.getByRole("button", { name: "启用" });

    // 本机暂停离线可点击唤醒；其他离线电脑仍保持禁用
    expect(resumeThisBtn).toBeEnabled();
    expect(resumeOtherBtn).toBeDisabled();

    fireEvent.click(resumeThisBtn);
    await waitFor(() =>
      expect(setModeSpy).toHaveBeenCalledWith(auth, "desktop", "dev-this-local"),
    );
    await waitFor(() => expect(getDevicesSpy).toHaveBeenCalledTimes(2));
    expect(await screen.findByText(/正在重新连接/)).toBeInTheDocument();
  });

  test("kill_switch 开启时展示维护告警并禁用本地电脑切换项", async () => {
    Object.defineProperty(navigator, "userAgent", { value: "ClarvyDesktop/0.5.2 (win32; x64)", configurable: true });
    vi.spyOn(api, "getDesktopReleaseLatest").mockResolvedValue(CONFIGURED_RELEASE);
    vi.spyOn(api, "getDesktopDevices").mockResolvedValue({
      ...ACTIVE_DEVICES,
      kill_switch: true,
      devices: [{ ...ACTIVE_DEVICES.devices[0]!, routing_mode: "cloud" }],
      active_routing_mode: "cloud",
    });

    render(<DesktopDevicesSection auth={auth} />);

    expect(await screen.findByTestId("desktop-killswitch-alert")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "启用" })).toBeDisabled();
  });

  test("添加电脑展示授权步骤，同名设备按 ID 重命名且不切换运行位置", async () => {
    vi.spyOn(api, "getDesktopReleaseLatest").mockResolvedValue(CONFIGURED_RELEASE);
    const first = ACTIVE_DEVICES.devices[0]!;
    const second = { ...first, id: "dev-mac-2", platform: "darwin", online: false };
    vi.spyOn(api, "getDesktopDevices")
      .mockResolvedValueOnce({ ...ACTIVE_DEVICES, devices: [first, second] })
      .mockResolvedValue({ ...ACTIVE_DEVICES, devices: [first, { ...second, public_name: "客厅电脑" }] });
    const rename = vi.spyOn(api, "renameDesktopDevice")
      .mockResolvedValue({ device_id: second.id, public_name: "客厅电脑" });
    const mode = vi.spyOn(api, "setDesktopRoutingMode");
    render(<DesktopDevicesSection auth={auth} />);
    fireEvent.click(await screen.findByRole("button", { name: "添加电脑" }));
    expect(screen.getByText(/登录同一账号/)).toBeInTheDocument();
    expect(screen.getByText("2 台已绑定 · 1 台可用")).toBeInTheDocument();
    const target = within(screen.getByTestId("desktop-device-dev-mac-2"));
    fireEvent.click(target.getByText("重命名"));
    fireEvent.change(await screen.findByRole("textbox"), { target: { value: " 客厅电脑 " } });
    fireEvent.click(screen.getByRole("button", { name: "保存名称" }));
    expect(await target.findByText("客厅电脑")).toBeInTheDocument();
    expect(rename).toHaveBeenCalledWith(auth, second.id, "客厅电脑");
    expect(mode).not.toHaveBeenCalled();
  });

  test("刷新失败不展示过期的可操作列表，也不显示为零台", async () => {
    vi.spyOn(api, "getDesktopReleaseLatest").mockResolvedValue(CONFIGURED_RELEASE);
    vi.spyOn(api, "getDesktopDevices").mockResolvedValueOnce(ACTIVE_DEVICES).mockRejectedValue(new Error("offline"));
    render(<DesktopDevicesSection auth={auth} />);
    fireEvent.click(await screen.findByRole("button", { name: "刷新" }));
    expect(await screen.findByText(/无法获取电脑状态/)).toBeInTheDocument();
    expect(screen.queryByText("移除")).toBeNull();
    expect(screen.queryByTestId("desktop-devices-empty")).toBeNull();
  });

  test("仅限本机的电脑显示授权指引；不能把当前 PC 的授权入口错当成远程电脑的开关", async () => {
    Object.defineProperty(navigator, "userAgent", { value: "Mozilla/5.0 Chrome/136.0.0.0", configurable: true });
    vi.spyOn(api, "getDesktopReleaseLatest").mockResolvedValue(CONFIGURED_RELEASE);
    const device = { ...ACTIVE_DEVICES.devices[0]!, id: "dev-linux-1", platform: "sim", online: false, local_only: true };
    vi.spyOn(api, "getDesktopDevices").mockResolvedValue({ ...ACTIVE_DEVICES, devices: [device] });
    const writeText = vi.fn().mockResolvedValue(undefined);
    Object.defineProperty(navigator, "clipboard", { value: { writeText }, configurable: true });

    const { unmount } = render(<DesktopDevicesSection auth={auth} />);

    const row = within(await screen.findByTestId("desktop-device-dev-linux-1"));
    expect(screen.getByTestId("desktop-device-status-dev-linux-1")).toHaveTextContent("仅本机可用");
    expect(row.queryByText("离线")).toBeNull();
    expect(row.getByText(/跨设备访问/)).toBeInTheDocument();
    expect(row.getByText("Linux")).toBeInTheDocument();
    expect(row.queryByText(/dev-linux-1/)).toBeNull();
    expect(row.queryByText(/证书/)).toBeNull();
    const diagSummary = row.getByText("诊断信息");
    expect(diagSummary.closest("details")?.open).toBe(false);
    fireEvent.click(diagSummary);
    fireEvent.click(row.getByRole("button", { name: /复制诊断信息/ }));
    await waitFor(() => expect(writeText).toHaveBeenCalledWith(expect.stringContaining("设备 ID：dev-linux-1")));
    unmount();

    // 另一台电脑没有跨设备授权，不能打开当前电脑的设置来冒充远程授权。
    Object.defineProperty(navigator, "userAgent", {
      value: "Mozilla/5.0 Electron/43.0.0 ClarvyDesktop/0.5.3 (darwin; arm64)",
      configurable: true,
    });
    const openSpy = vi.spyOn(window, "open").mockReturnValue(null);
    resetDesktopExecutionEnvStoreForTest();
    render(<DesktopDevicesSection auth={auth} />);
    const remoteRow = within(await screen.findByTestId("desktop-device-dev-linux-1"));
    expect(remoteRow.getByText(/允许同账号跨设备访问/)).toBeVisible();
    expect(remoteRow.queryByRole("button", { name: /开启跨设备访问|暂停|启用/ })).toBeNull();
    expect(openSpy).not.toHaveBeenCalled();
  });

  test("桌面端本机未启用时主按钮直接显示「启用这台电脑」，点击直达并监听状态变化自动刷新", async () => {
    Object.defineProperty(navigator, "userAgent", {
      value: "Mozilla/5.0 Electron/43.0.0 ClarvyDesktop/0.5.3 (darwin; arm64)",
      configurable: true,
    });
    const openSpy = vi.spyOn(window, "open").mockReturnValue(null);
    vi.spyOn(api, "getDesktopReleaseLatest").mockResolvedValue(CONFIGURED_RELEASE);
    const getDevices = vi
      .spyOn(api, "getDesktopDevices")
      .mockResolvedValueOnce({
        local_mode_available: true,
        kill_switch: false,
        active_routing_mode: "cloud",
        devices: [],
      })
      .mockResolvedValue({
        ...ACTIVE_DEVICES,
        native_local: { version: 1, account: "3", state: "ready", device_id: "dev-win-1" },
      });

    render(<DesktopDevicesSection auth={auth} />);
    const enableBtn = await screen.findByTestId("desktop-enable-this-machine-btn");
    expect(enableBtn).toHaveTextContent("启用这台电脑");
    fireEvent.click(enableBtn);
    expect(openSpy).toHaveBeenCalledWith("/__desktop/local-host", "_blank");
    expect(screen.getByRole("status")).toHaveTextContent("完成后将自动刷新列表");

    act(() => {
      window.dispatchEvent(new Event("clarvy:devices-changed"));
    });
    await waitFor(() => expect(getDevices).toHaveBeenCalledTimes(2));
    expect(await screen.findByText("DESKTOP-STUDIO")).toBeInTheDocument();
  });

  test("操作报错按 DESKTOP_KILLSWITCH / NO_LIVE_DEVICE / DEVICE_LIMIT 映射清晰中文", async () => {
    vi.spyOn(api, "getDesktopReleaseLatest").mockResolvedValue(CONFIGURED_RELEASE);
    vi.spyOn(api, "getDesktopDevices").mockResolvedValue(ACTIVE_DEVICES);
    vi.spyOn(api, "revokeDesktopDevice").mockRejectedValueOnce(
      new ApiError({ status: 404, code: "NO_LIVE_DEVICE", message: "device not found" }),
    );
    render(<DesktopDevicesSection auth={auth} />);
    fireEvent.click(await screen.findByRole("button", { name: "移除" }));
    fireEvent.click(await screen.findByRole("button", { name: "确认移除" }));
    expect(await screen.findByRole("alert")).toHaveTextContent("这台电脑已移除或授权失效，请重新启用");
  });

  test("打开桌面版设置或本机文件夹设置前先触发 onCloseSettings，避免弹窗三层叠压", async () => {
    Object.defineProperty(navigator, "userAgent", {
      value: "Mozilla/5.0 Electron/43.0.0 ClarvyDesktop/0.5.6 (darwin; arm64)",
      configurable: true,
    });
    const openSpy = vi.spyOn(window, "open").mockReturnValue(null);
    const onCloseSettings = vi.fn();
    vi.spyOn(api, "getDesktopReleaseLatest").mockResolvedValue(CONFIGURED_RELEASE);
    vi.spyOn(api, "getDesktopDevices").mockResolvedValue(ACTIVE_DEVICES);

    render(<DesktopDevicesSection auth={auth} onCloseSettings={onCloseSettings} />);
    fireEvent.click(await screen.findByTestId("desktop-action-settings"));
    expect(onCloseSettings).toHaveBeenCalledTimes(1);
    expect(openSpy).toHaveBeenLastCalledWith("/__desktop/settings", "_blank");

    fireEvent.click(screen.getByTestId("desktop-action-local-host"));
    expect(onCloseSettings).toHaveBeenCalledTimes(2);
    expect(openSpy).toHaveBeenLastCalledWith("/__desktop/local-host", "_blank");
  });
});

describe("桌面版统一设置", () => {
  const nativeState = {
    phase: "ready", message: "", signedIn: true, autoLaunch: false, closeToTray: true,
    remoteAccess: false, permissionMode: "default",
    folders: [
      { id: "folder-id-1", name: "工作目录", available: true },
      { id: "folder-id-2", name: "移走的文件夹", available: false },
    ],
  };

  function setupDesktop(killSwitch = false, version = "0.6.2", release = CONFIGURED_RELEASE) {
    Object.defineProperty(navigator, "userAgent", {
      value: `Mozilla/5.0 Electron/43.0.0 ClarvyDesktop/${version} (win32; x64)`, configurable: true,
    });
    vi.spyOn(api, "getDesktopReleaseLatest").mockResolvedValue(release);
    vi.spyOn(api, "getDesktopDevices").mockResolvedValue({
      ...ACTIVE_DEVICES,
      kill_switch: killSwitch,
      native_local: { version: 1, account: "3", state: "ready", device_id: "dev-win-1" },
      devices: [ACTIVE_DEVICES.devices[0]!, {
        ...ACTIVE_DEVICES.devices[0]!, id: "other", public_name: "另一台电脑", online: false, local_only: true,
      }],
    });
    const open = vi.spyOn(window, "open").mockReturnValue(null);
    render(<DesktopDevicesSection auth={auth} />);
    return (op: string, state: typeof nativeState | null = nativeState) => {
      const url = new URL(String(open.mock.calls.at(-1)?.[0]), location.origin);
      expect(url.pathname).toBe("/__desktop/preferences");
      expect(url.searchParams.get("op")).toBe(op);
      if (op !== "refresh") expect(url.searchParams.get("scope")).toBe("account-scope");
      act(() => {
        window.dispatchEvent(new CustomEvent("clarvy:desktop-preferences", {
          detail: { request: url.searchParams.get("request"), scope: "account-scope", state },
        }));
      });
      return url.searchParams;
    };
  }

  test("新版统一设置发现更新时打开原生更新面板，不要求手动下载", async () => {
    const respond = setupDesktop(false, "0.7.0", { ...CONFIGURED_RELEASE, version: "0.7.1" });
    respond("refresh");
    expect(await screen.findByText("发现新版本 v0.7.1")).toBeVisible();
    fireEvent.click(screen.getByRole("button", { name: "查看更新" }));
    respond("update");
    expect(within(screen.getByTestId("desktop-preferences")).queryByRole("link")).toBeNull();
  });

  test("0.7 起未添加文件夹也可在主设置显式启用，收到本机回执后才切换状态", async () => {
    const respond = setupDesktop(false, "0.7.0");
    respond("refresh", { ...nativeState, phase: "folder", folders: [] });
    await screen.findByTestId("desktop-device-dev-win-1");
    const connect = screen.getByRole("button", { name: "启用这台电脑" });
    expect(connect).toBeEnabled();
    expect(screen.queryByText("等待添加文件夹")).toBeNull();
    expect(screen.getByTestId("desktop-preferences")).toHaveTextContent("操作应用不必添加文件夹");
    expect(screen.getByTestId("desktop-preferences")).toHaveTextContent("首次操作应用和共享窗口截图前，都会请你确认");
    fireEvent.click(connect);
    expect(connect).toBeDisabled();
    respond("connect", { ...nativeState, phase: "ready", folders: [] });
    expect(screen.getByRole("button", { name: "暂停" })).toBeEnabled();
    expect(screen.getByRole("button", { name: "添加文件夹" })).toBeEnabled();
  });

  test("主设置只保留两档审批，收到原生回执前不升级权限，取消时保持原值", async () => {
    const respond = setupDesktop();
    respond("refresh");
    await screen.findByTestId("desktop-device-dev-win-1");
    expect(screen.queryByTestId("desktop-action-settings")).toBeNull();
    expect(screen.queryByTestId("desktop-action-local-host")).toBeNull();
    expect(screen.queryByTestId("desktop-download-card")).toBeNull();
    expect(screen.getAllByRole("radio")).toHaveLength(2);
    const automatic = screen.getByRole("radio", { name: "自动审批" });
    const full = screen.getByRole("radio", { name: "完全允许" });
    expect(automatic).toBeChecked();
    expect(screen.getByText(/高风险操作在对话中向你确认/)).toBeVisible();
    fireEvent.click(full);
    expect(automatic).toBeChecked();
    expect(full).toBeDisabled();
    respond("full-access");
    expect(automatic).toBeChecked();
    fireEvent.click(full);
    respond("full-access", { ...nativeState, permissionMode: "bypassPermissions" });
    expect(full).toBeChecked();
    fireEvent.click(automatic);
    respond("automatic");
    expect(automatic).toBeChecked();
  });

  test("只调整当前电脑，不对远端设备显示本机开关；授权按不透明文件夹 ID 操作", async () => {
    const respond = setupDesktop();
    respond("refresh");
    const remote = within(await screen.findByTestId("desktop-device-other"));
    expect(remote.getByText(/允许同账号跨设备访问/)).toBeVisible();
    expect(remote.queryByRole("switch")).toBeNull();
    expect(screen.getAllByRole("button", { name: "暂停" })).toHaveLength(1);
    fireEvent.click(screen.getByRole("switch", { name: "允许同账号跨设备访问" }));
    respond("remote-on", { ...nativeState, remoteAccess: true });
    expect(screen.getByRole("switch", { name: "允许同账号跨设备访问" })).toBeChecked();
    fireEvent.click(screen.getByRole("button", { name: "移除授权 工作目录" }));
    expect(respond("remove-folder").get("folder")).toBe("folder-id-1");
    fireEvent.click(screen.getByRole("button", { name: "重新定位 移走的文件夹" }));
    expect(respond("relocate-folder").get("folder")).toBe("folder-id-2");
    fireEvent.click(screen.getByRole("button", { name: "暂停" }));
    respond("pause", { ...nativeState, phase: "paused" });
    fireEvent.click(screen.getByRole("button", { name: "启用这台电脑" }));
    respond("connect", { ...nativeState, phase: "folder", folders: [] });
    expect(screen.getByText("等待添加文件夹")).toBeVisible();
    expect(screen.queryByRole("button", { name: "启用这台电脑" })).toBeNull();
    expect(screen.queryByRole("button", { name: "重试连接" })).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "添加文件夹" }));
    respond("add-folder");
  });

  test("检查更新、开机和托盘偏好留在设置内；服务器和诊断按需展开", async () => {
    const respond = setupDesktop();
    respond("refresh");
    await screen.findByTestId("desktop-device-dev-win-1");
    fireEvent.click(screen.getByRole("switch", { name: "开机自动启动" }));
    respond("autostart-on", { ...nativeState, autoLaunch: true });
    expect(screen.getByRole("switch", { name: "开机自动启动" })).toBeChecked();
    fireEvent.click(screen.getByRole("switch", { name: /最小化到托盘/ }));
    respond("tray-off");
    fireEvent.click(screen.getByRole("button", { name: "检查更新" }));
    respond("update");
    const advanced = screen.getByText("服务器与诊断");
    expect(advanced.closest("details")?.open).toBe(false);
    fireEvent.click(advanced);
    fireEvent.click(screen.getByRole("button", { name: "管理服务器" }));
    respond("servers");
    const prefs = within(screen.getByTestId("desktop-preferences"));
    fireEvent.click(prefs.getByRole("button", { name: "复制诊断信息" }));
    respond("diagnostics");
  });

  test("服务维护期间不扩大授权，但仍允许撤回已保存的完全允许和跨设备访问", async () => {
    const respond = setupDesktop(true);
    respond("refresh", { ...nativeState, permissionMode: "bypassPermissions", remoteAccess: true });
    await screen.findByTestId("desktop-killswitch-alert");
    expect(screen.getByRole("button", { name: "添加文件夹" })).toBeDisabled();
    fireEvent.click(screen.getByRole("radio", { name: "自动审批" }));
    respond("automatic", { ...nativeState, remoteAccess: true });
    expect(screen.getByRole("radio", { name: "完全允许" })).toBeDisabled();
    const access = screen.getByRole("switch", { name: "允许同账号跨设备访问" });
    fireEvent.click(access);
    respond("remote-off");
    expect(access).not.toBeChecked();
    expect(access).toBeDisabled();
  });

  test("读取失败不给伪造默认值，重试后区分本机重新授权和服务重绑", async () => {
    const respond = setupDesktop();
    respond("refresh", null);
    await screen.findByTestId("desktop-device-dev-win-1");
    expect(screen.queryByRole("radio")).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "重试" }));
    respond("refresh", { ...nativeState, phase: "revoked" });
    expect(screen.getByRole("radio", { name: "完全允许" })).toBeDisabled();
    fireEvent.click(screen.getByRole("button", { name: "重新授权" }));
    respond("connect", { ...nativeState, phase: "pin-changed" });
    fireEvent.click(screen.getByRole("button", { name: "重新绑定" }));
    respond("rebind");
    expect(screen.getByText("已就绪")).toBeVisible();
  });
});
