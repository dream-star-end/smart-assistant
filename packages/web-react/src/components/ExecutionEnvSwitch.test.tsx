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
  it("网页端未配对桌面设备时隐藏，配对后展示「本机桌面」+ 在线绿点并可切换到云端容器", async () => {
    Object.defineProperty(navigator, "userAgent", {
      value: "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) Chrome/136.0.0.0",
      configurable: true,
    });
    vi.spyOn(api, "getDesktopDevices").mockResolvedValueOnce({
      local_mode_available: true,
      kill_switch: false,
      active_routing_mode: "cloud",
      devices: [],
    });

    const { unmount } = renderWithToast(<ExecutionEnvSwitch auth={auth} models={MODELS} />);
    await waitFor(() => expect(api.getDesktopDevices).toHaveBeenCalledTimes(1));
    expect(screen.queryByTestId("execution-env-trigger")).toBeNull();
    unmount();

    resetDesktopExecutionEnvStoreForTest();
    vi.spyOn(api, "getDesktopDevices").mockResolvedValueOnce(PAIRED_DESKTOP_DEVICES);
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
      value: "Mozilla/5.0 (Windows NT 10.0; Win64; x64) Chrome/136.0.0.0",
      configurable: true,
    });
    vi.spyOn(api, "getDesktopDevices").mockResolvedValueOnce({
      ...PAIRED_DESKTOP_DEVICES,
      devices: [{ ...PAIRED_DESKTOP_DEVICES.devices[0]!, online: false }],
    });

    const { unmount } = renderWithToast(<ExecutionEnvSwitch auth={auth} models={MODELS} />);
    await screen.findByTestId("execution-env-trigger");
    expect(screen.getByTestId("execution-env-status-dot")).toHaveAttribute("data-online", "false");
    unmount();

    resetDesktopExecutionEnvStoreForTest();
    vi.spyOn(api, "getDesktopDevices").mockResolvedValueOnce({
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
