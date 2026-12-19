import "@testing-library/jest-dom/vitest";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { resetDesktopExecutionEnvStoreForTest } from "../hooks/useDesktopExecutionEnv";
import { api, type DesktopDevicesResponse } from "../lib/api";
import { createMemoryAuthSession } from "../lib/authSession";
import { useState } from "react";
import { useSessionExecution } from "../hooks/useSessionExecution";
import { sessionDevice, selectSessionDevice } from "../lib/sessionExecution";
import { ComposerPlusMenu } from "./ComposerPlusMenu";
import { ExecutionEnvSwitch, ExecutionMenuContext } from "./ExecutionEnvSwitch";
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

const manage = vi.fn();
function SessionComposer({ sid = "draft", busy = false, uid = "42", canChange = () => !busy }) {
  const route = useSessionExecution(auth, uid, sid, canChange);
  const [open, setOpen] = useState(false);
  return (
    <ToastProvider>
      <ExecutionMenuContext.Provider value={{ route, disabled: false, manage }}>
        <ComposerPlusMenu open={open} onOpenChange={setOpen} canGoal={false} visibleGoal={null} onOpenGoal={() => {}} />
        <ExecutionEnvSwitch key={sid} />
      </ExecutionMenuContext.Provider>
    </ToastProvider>
  );
}

beforeEach(() => {
  resetDesktopExecutionEnvStoreForTest();
  vi.spyOn(api, "getDesktopDevices").mockResolvedValue(PAIRED_DESKTOP_DEVICES);
});
afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  localStorage.clear();
  resetDesktopExecutionEnvStoreForTest();
  Object.defineProperty(navigator, "userAgent", { value: originalUserAgent, configurable: true });
});

const trigger = () => screen.getByTestId("execution-env-trigger");
const expectCloud = () => expect(screen.queryByTestId("execution-env-trigger")).toBeNull();
async function openFromPlus() {
  fireEvent.pointerDown(screen.getByLabelText("更多选项"), { button: 0, ctrlKey: false });
  const entry = await screen.findByTestId("composer-menu-execution");
  expect(entry).toHaveTextContent("云端环境");
  fireEvent.click(entry);
  expect(await screen.findByTestId("execution-env-option-cloud")).toHaveAttribute("aria-checked", "true");
}
const local = () => screen.findByTestId("execution-env-option-desktop");
describe("会话运行环境", () => {
  it("native default pins only this computer, then remembers an explicit cloud choice across reloads", async () => {
    Object.defineProperty(navigator, "userAgent", { value: "ClarvyDesktop/0.5.3 (win32; x64) ClarvyLocal/1", configurable: true });
    const pc = { ...PAIRED_DESKTOP_DEVICES.devices[0]!, id: "pc", public_name: "my-pc" };
    vi.mocked(api.getDesktopDevices).mockResolvedValue({
      ...PAIRED_DESKTOP_DEVICES, devices: [...PAIRED_DESKTOP_DEVICES.devices, pc],
      native_local: { account: "42", version: 1, state: "ready", device_id: "pc" },
    });
    const app = render(<SessionComposer />);
    await waitFor(() => expect(sessionDevice("42", "draft")).toBe("pc"));
    expect(trigger()).toHaveTextContent("本机");
    fireEvent.click(trigger());
    fireEvent.click(await screen.findByTestId("execution-env-option-cloud"));
    await waitFor(expectCloud);
    app.unmount();
    const next = render(<SessionComposer />);
    expectCloud();
    next.rerender(<SessionComposer sid="new" />);
    await waitFor(() => expect(sessionDevice("42", "new")).toBe("pc"));
  });

  it("native startup blocks cloud until explicit choice; never guesses a sibling PC or steals a busy session", async () => {
    Object.defineProperty(navigator, "userAgent", { value: "ClarvyDesktop/0.5.3 (win32; x64) ClarvyLocal/1", configurable: true });
    vi.mocked(api.getDesktopDevices).mockResolvedValue({
      ...PAIRED_DESKTOP_DEVICES, native_local: { account: "42", version: 1, state: "folder", device_id: null },
    });
    const app = render(<SessionComposer />);
    expect(trigger()).toHaveAttribute("data-execution-env", "desktop");
    await waitFor(() => expect(trigger()).toHaveTextContent("打开项目"));
    expect(sessionDevice("42", "draft")).toBeNull();
    fireEvent.click(trigger());
    fireEvent.click(await screen.findByTestId("execution-env-option-cloud"));
    await waitFor(expectCloud);
    vi.mocked(api.getDesktopDevices).mockResolvedValue({
      ...PAIRED_DESKTOP_DEVICES, native_local: { account: "42", version: 1, state: "ready", device_id: "dev-1" },
    });
    let busy = true;
    const canChange = () => !busy;
    app.rerender(<SessionComposer sid="next" canChange={canChange} />);
    window.dispatchEvent(new Event("clarvy:devices-changed"));
    await waitFor(() => expect(api.getDesktopDevices).toHaveBeenCalledTimes(3));
    expect(sessionDevice("42", "next")).toBeNull();
    busy = false;
    app.rerender(<SessionComposer sid="next" canChange={canChange} />);
    await waitFor(() => expect(sessionDevice("42", "next")).toBe("dev-1"));
  });

  it.each(["Chrome/136", "Electron/43 ClarvyDesktop/0.5.3 (darwin; arm64)"])("%s: 云端仅在＋菜单选择，选中本机才显示状态按钮，不改变账号级设备连接", async ua => {
    Object.defineProperty(navigator, "userAgent", { value: ua, configurable: true });
    const globalWrite = vi.spyOn(api, "setDesktopRoutingMode");
    const view = render(<SessionComposer />);
    expectCloud();
    await openFromPlus();
    const option = await local();
    expect(option).toHaveTextContent("MacBook-Pro");
    expect(option).toHaveTextContent("仅限远程模型");
    fireEvent.click(option);
    await waitFor(() => expect(trigger()).toHaveTextContent("MacBook-Pro"));
    expect(sessionDevice("42", "draft")).toBe("dev-1");
    view.rerender(<SessionComposer sid="second" />);
    expectCloud();
    view.rerender(<SessionComposer uid="43" />);
    expectCloud();
    view.rerender(<SessionComposer />);
    expect(trigger()).toHaveTextContent("MacBook-Pro");
    fireEvent.click(trigger());
    expect(await local()).toHaveAttribute("aria-checked", "true");
    fireEvent.click(screen.getByTestId("execution-env-option-cloud"));
    await waitFor(expectCloud);
    expect(globalWrite).not.toHaveBeenCalled();
  });

  it.each(["offline", "maintenance", "revoked", "unconfirmed"])("%s: 保留原设备，显式切云才释放", async reason => {
    selectSessionDevice("42", "draft", "dev-1");
    const read = vi.mocked(api.getDesktopDevices);
    if (reason === "unconfirmed") read.mockRejectedValue(new Error("offline"));
    else read.mockResolvedValue({ ...PAIRED_DESKTOP_DEVICES, kill_switch: reason === "maintenance",
      devices: reason === "revoked" ? [] : [{ ...PAIRED_DESKTOP_DEVICES.devices[0]!, online: reason !== "offline" }] });
    render(<SessionComposer />);
    fireEvent.click(trigger());
    if (reason === "unconfirmed") await screen.findByText("暂时无法获取设备状态");
    else if (reason === "revoked") await screen.findByText(/原设备已不可用/);
    else expect(await local()).toBeDisabled();
    expect(trigger()).toHaveAttribute("data-execution-env", "desktop");
    expect(screen.getByTestId("execution-env-status-dot")).toHaveAttribute("data-online", "false");
    fireEvent.click(screen.getByTestId("execution-env-option-cloud"));
    await waitFor(expectCloud);
  });

  it("运行中锁定，Esc 关闭，管理设备可用", async () => {
    selectSessionDevice("42", "draft", "dev-1");
    render(<SessionComposer busy />);
    fireEvent.click(trigger());
    expect(await local()).toBeDisabled();
    expect(screen.getByTestId("execution-env-option-cloud")).toBeDisabled();
    fireEvent.keyDown(document.activeElement!, { key: "Escape" });
    await waitFor(() => expect(screen.queryByTestId("execution-env-popover")).toBeNull());
    fireEvent.click(trigger());
    fireEvent.click(await screen.findByText("管理设备"));
    expect(manage).toHaveBeenCalledOnce();
  });

  it("同名设备按平台和短 ID 区分，切换后记住精确目标", async () => {
    const first = PAIRED_DESKTOP_DEVICES.devices[0]!;
    vi.mocked(api.getDesktopDevices).mockResolvedValue({ ...PAIRED_DESKTOP_DEVICES,
      devices: [first, { ...first, id: "76543210-second", platform: "macos" }] });
    render(<SessionComposer />);
    await openFromPlus();
    fireEvent.click(await screen.findByText("macOS · 76543210"));
    await waitFor(() => expect(screen.queryByTestId("composer-plus-menu-content")).toBeNull());
    fireEvent.click(trigger());
    const choices = await screen.findAllByTestId("execution-env-option-desktop");
    expect(choices[0]).toHaveAttribute("aria-checked", "false");
    expect(choices[1]).toHaveAttribute("aria-checked", "true");
  });

  it("只有桌面壳可以打开本机工作区", async () => {
    Object.defineProperty(navigator, "userAgent", { value: "ClarvyDesktop/0.5.3", configurable: true });
    vi.mocked(api.getDesktopDevices).mockResolvedValue({ ...PAIRED_DESKTOP_DEVICES, devices: [] });
    const open = vi.spyOn(window, "open").mockReturnValue(null);
    render(<SessionComposer />);
    await openFromPlus();
    fireEvent.click(await screen.findByTestId("execution-env-enable-local-host"));
    expect(open).toHaveBeenCalledWith("/__desktop/local-host", "_blank");
  });
});
