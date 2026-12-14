import "@testing-library/jest-dom/vitest";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  EXECUTION_ENV_CHANGED_EVENT,
  resetDesktopExecutionEnvStoreForTest,
} from "../hooks/useDesktopExecutionEnv";
import { api, type DesktopDevicesResponse } from "../lib/api";
import { createMemoryAuthSession } from "../lib/authSession";
import type { PublicModel } from "../lib/types";
import { ExecutionEnvSwitch } from "./ExecutionEnvSwitch";
import { ToastProvider } from "./ui";

const auth = createMemoryAuthSession(() => {}, "tok-exec-switch");
const originalUserAgent = navigator.userAgent;

const PAIRED_DESKTOP_DEVICES: DesktopDevicesResponse = {
  local_mode_available: true,
  kill_switch: false,
  active_routing_mode: "desktop",
  devices: [
    {
      id: "dev-1",
      public_name: "MacBook-Pro",
      platform: "darwin",
      online: true,
      routing_mode: "desktop",
      cert_expires_at: "2027-12-13T00:00:00.000Z",
      last_enrolled_at: "2026-12-10T08:00:00.000Z",
      last_seen_at: "2026-12-14T06:00:00.000Z",
    },
  ],
};

const MODELS: PublicModel[] = [
  { id: "gpt-6.2-sol", display_name: "GPT-6.2 Sol", placement: "local" },
  { id: "gpt-6.2-sol-remote", display_name: "GPT-6.2 Sol Remote", placement: "remote_pool" },
];

function renderWithToast(ui: React.ReactElement) {
  return render(<ToastProvider>{ui}</ToastProvider>);
}

beforeEach(() => {
  resetDesktopExecutionEnvStoreForTest();
});

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  resetDesktopExecutionEnvStoreForTest();
  Object.defineProperty(navigator, "userAgent", {
    value: originalUserAgent,
    configurable: true,
  });
});

describe("ExecutionEnvSwitch", () => {
  it("网页聊天即使账号已配对也不读设备或展示切换器", async () => {
    const read = vi.spyOn(api, "getDesktopDevices").mockResolvedValue(PAIRED_DESKTOP_DEVICES);
    renderWithToast(<ExecutionEnvSwitch auth={auth} models={MODELS} />);
    expect(read).not.toHaveBeenCalled();
    expect(screen.queryByTestId("execution-env-trigger")).toBeNull();
  });

  it("桌面端配对后展示设备与在线状态，可切换至云端", async () => {
    Object.defineProperty(navigator, "userAgent", {
      value: "Electron/43.0.0 ClarvyDesktop/0.5.2 (darwin; arm64)", configurable: true,
    });
    vi.spyOn(api, "getDesktopDevices").mockResolvedValue(PAIRED_DESKTOP_DEVICES);
    const setModeSpy = vi
      .spyOn(api, "setDesktopRoutingMode")
      .mockResolvedValue({ ok: true, mode: "cloud", has_device: true, device_id: "dev-1" });
    const onSwitched = vi.fn();
    const events: CustomEvent[] = [];
    const listener = (e: Event) => events.push(e as CustomEvent);
    window.addEventListener(EXECUTION_ENV_CHANGED_EVENT, listener);

    try {
      renderWithToast(
        <ExecutionEnvSwitch
          auth={auth}
          models={MODELS}
          currentModel={MODELS[1]}
          onSwitched={onSwitched}
        />,
      );

      const trigger = await screen.findByTestId("execution-env-trigger");
      expect(trigger).toHaveTextContent("本机桌面");
      expect(trigger).toHaveAttribute("data-execution-env", "desktop");
      expect(screen.getByTestId("execution-env-status-dot")).toHaveAttribute("data-online", "true");

      fireEvent.click(trigger);
      const popover = await screen.findByTestId("execution-env-popover");
      expect(popover).toHaveTextContent("本机桌面（MacBook-Pro）");
      expect(popover).toHaveTextContent("仅可用远程服务池模型");
      expect(popover).toHaveTextContent("在云端隔离容器执行 · 可用全部模型");

      fireEvent.click(screen.getByTestId("execution-env-option-cloud"));
      await waitFor(() => expect(setModeSpy).toHaveBeenCalledWith(auth, "cloud"));
      await waitFor(() => expect(trigger).toHaveTextContent("云端容器"));
      expect(trigger).toHaveAttribute("data-execution-env", "cloud");
      expect(onSwitched).toHaveBeenCalledWith("cloud");
      expect(events).toHaveLength(1);
      expect(events[0]?.detail).toMatchObject({ mode: "cloud", previousMode: "desktop" });
    } finally {
      window.removeEventListener(EXECUTION_ENV_CHANGED_EVENT, listener);
    }
  });

  it("状态获取失败时不假定云端，显式切云并收到确认后才显示云端", async () => {
    Object.defineProperty(navigator, "userAgent", { value: "ClarvyDesktop/0.5.2", configurable: true });
    vi.spyOn(api, "getDesktopDevices").mockRejectedValue(new Error("offline"));
    const switchMode = vi.spyOn(api, "setDesktopRoutingMode")
      .mockResolvedValue({ ok: true, mode: "cloud", has_device: false });
    renderWithToast(<ExecutionEnvSwitch auth={auth} models={MODELS} />);
    const trigger = await screen.findByTestId("execution-env-trigger");
    fireEvent.click(trigger);
    await screen.findByText("暂时无法获取设备状态");
    expect(trigger).toHaveTextContent("待确认");
    const cloud = screen.getByTestId("execution-env-option-cloud");
    expect(cloud).toHaveAttribute("aria-checked", "false");
    fireEvent.click(cloud);
    await waitFor(() => expect(trigger).toHaveTextContent("云端容器"));
    expect(switchMode).toHaveBeenCalledWith(auth, "cloud");
  });

  it("late device refresh must not undo an explicit switch", async () => {
    Object.defineProperty(navigator, "userAgent", { value: "ClarvyDesktop/0.5.2", configurable: true });
    let release!: (value: DesktopDevicesResponse) => void;
    const slow = new Promise<DesktopDevicesResponse>(resolve => { release = resolve; });
    vi.spyOn(api, "getDesktopDevices").mockResolvedValueOnce(PAIRED_DESKTOP_DEVICES).mockReturnValueOnce(slow);
    vi.spyOn(api, "setDesktopRoutingMode").mockResolvedValue({ ok: true, mode: "cloud", has_device: true });
    renderWithToast(<ExecutionEnvSwitch auth={auth} models={MODELS} />);
    const trigger = await screen.findByTestId("execution-env-trigger");
    await waitFor(() => expect(trigger).toHaveAttribute("data-execution-env", "desktop"));
    fireEvent.click(trigger);
    fireEvent.click(await screen.findByTestId("execution-env-option-cloud"));
    await waitFor(() => expect(trigger).toHaveAttribute("data-execution-env", "cloud"));
    release(PAIRED_DESKTOP_DEVICES);
    await slow;
    expect(trigger).toHaveAttribute("data-execution-env", "cloud");
  });

  it("桌面端内尚未配对设备时始终可见，浮层提供「启用本机执行环境」一键触发 local-host", async () => {
    Object.defineProperty(navigator, "userAgent", {
      value: "Mozilla/5.0 Electron/43.0.0 ClarvyDesktop/0.5.0 (win32; x64)",
      configurable: true,
    });
    const openSpy = vi.spyOn(window, "open").mockReturnValue(null);
    vi.spyOn(api, "getDesktopDevices").mockResolvedValue({
      local_mode_available: true,
      kill_switch: false,
      active_routing_mode: "cloud",
      devices: [],
    });

    renderWithToast(<ExecutionEnvSwitch auth={auth} models={MODELS} />);
    const trigger = await screen.findByTestId("execution-env-trigger");
    expect(trigger).toHaveTextContent("云端容器");

    fireEvent.click(trigger);
    const enableBtn = await screen.findByTestId("execution-env-enable-local-host");
    expect(enableBtn).toHaveTextContent("启用本机执行环境");

    fireEvent.click(enableBtn);
    expect(openSpy).toHaveBeenCalledWith("/__desktop/local-host", "_blank");
  });

  it("设备离线时展示离线琥珀点，killSwitch 开启时禁用本机选项并展示维护说明，Esc 关闭浮层", async () => {
    Object.defineProperty(navigator, "userAgent", {
      value: "Electron/43.0.0 ClarvyDesktop/0.5.2 (win32; x64)",
      configurable: true,
    });
    vi.spyOn(api, "getDesktopDevices").mockResolvedValue({
      ...PAIRED_DESKTOP_DEVICES,
      devices: [{ ...PAIRED_DESKTOP_DEVICES.devices[0]!, online: false }],
    });

    const { unmount } = renderWithToast(<ExecutionEnvSwitch auth={auth} models={MODELS} />);
    const offline = await screen.findByTestId("execution-env-trigger");
    fireEvent.click(offline);
    expect(await screen.findByTestId("execution-env-option-desktop")).toBeDisabled();
    expect(screen.getByRole("button", { name: /检查连接/ })).toBeEnabled();
    expect(screen.getByTestId("execution-env-status-dot")).toHaveAttribute("data-online", "false");
    unmount();

    resetDesktopExecutionEnvStoreForTest();
    vi.spyOn(api, "getDesktopDevices").mockResolvedValue({
      ...PAIRED_DESKTOP_DEVICES,
      kill_switch: true,
      active_routing_mode: "desktop",
    });

    renderWithToast(<ExecutionEnvSwitch auth={auth} models={MODELS} />);
    const trigger = await screen.findByTestId("execution-env-trigger");
    // killSwitch 熔断时生效环境强制回落云端容器
    expect(trigger).toHaveAttribute("data-execution-env", "cloud");

    fireEvent.click(trigger);
    const desktopOption = await screen.findByTestId("execution-env-option-desktop");
    expect(desktopOption).toBeDisabled();
    expect(screen.getByTestId("execution-env-killswitch-note")).toHaveTextContent("临时维护中");

    fireEvent.keyDown(document.activeElement ?? popoverTarget(), { key: "Escape" });
    await waitFor(() => expect(screen.queryByTestId("execution-env-popover")).toBeNull());
  });
});

function popoverTarget(): HTMLElement {
  return screen.getByTestId("execution-env-popover");
}
