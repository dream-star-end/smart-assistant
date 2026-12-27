import "@testing-library/jest-dom/vitest";
import { act, cleanup, fireEvent, render, renderHook, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { resetDesktopExecutionEnvStoreForTest } from "../hooks/useDesktopExecutionEnv";
import { api, type DesktopDevicesResponse } from "../lib/api";
import { createMemoryAuthSession } from "../lib/authSession";
import { useSessionExecution } from "../hooks/useSessionExecution";
import {
  clearExecutionHandoff,
  clearProjectCloudStart,
  queueExecutionHandoff,
  queueProjectCloudStart,
  sessionDevice,
  selectSessionDevice,
} from "../lib/sessionExecution";
import { Composer } from "./Composer";
import { ExecutionMenuContext, ExecutionStatusBar } from "./ExecutionEnvSwitch";
import { ToastProvider } from "./ui";

const auth = createMemoryAuthSession(() => {}, "tok-exec-switch");
const originalUserAgent = navigator.userAgent;
const NATIVE_UA = "ClarvyDesktop/0.5.3 (win32; x64) ClarvyLocal/1";

const MAC = {
  id: "dev-1",
  public_name: "MacBook-Pro",
  platform: "macos",
  online: true,
  routing_mode: "desktop" as const,
  cert_expires_at: "2027-12-13T00:00:00.000Z",
  last_enrolled_at: "2026-12-10T08:00:00.000Z",
  last_seen_at: "2026-12-14T06:00:00.000Z",
  project_roots: [],
};
const PAIRED_DESKTOP_DEVICES: DesktopDevicesResponse = {
  local_mode_available: true,
  kill_switch: false,
  active_routing_mode: "desktop",
  devices: [MAC],
};
const PC = { ...MAC, id: "pc", public_name: "my-pc", platform: "windows" };
const NATIVE_READY: DesktopDevicesResponse = {
  ...PAIRED_DESKTOP_DEVICES, devices: [MAC, PC],
  native_local: { account: "42", version: 1, state: "ready", device_id: "pc" },
};

const manage = vi.fn();
const handoff = vi.fn();
function SessionComposer({
  sid = "draft", busy = false, uid = "42", canChange = () => !busy, draft = true, projectId = null as string | null,
  status = false,
}) {
  const route = useSessionExecution(auth, uid, sid, canChange, { draft, projectId });
  return (
    <ToastProvider>
      <ExecutionMenuContext.Provider value={{ route, disabled: false, manage, handoff }}>
        <Composer onSend={() => {}} />
        {status && route.localMessage && <ExecutionStatusBar message={route.localMessage} />}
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
  clearExecutionHandoff();
  clearProjectCloudStart();
  resetDesktopExecutionEnvStoreForTest();
  Object.defineProperty(navigator, "userAgent", { value: originalUserAgent, configurable: true });
});

const ua = (value: string) => Object.defineProperty(navigator, "userAgent", { value, configurable: true });
// OCV5-1492 / 1540：单测＋菜单会漏掉工具栏另挂的按钮，必须挂载真实 Composer。
function expectNoToolbarPicker() {
  const toolbar = screen.getByTestId("composer-tool-row");
  expect(toolbar.querySelector("[data-execution-env]")).toBeNull();
  expect(toolbar).not.toHaveTextContent(/运行位置|运行环境|云端|本机|MacBook-Pro|my-pc/);
}

const openPlus = async () => {
  fireEvent.pointerDown(screen.getByLabelText("更多选项"), { button: 0, ctrlKey: false });
  await screen.findByTestId("composer-plus-menu-content");
};
const openEntry = async () => {
  await openPlus();
  return screen.findByTestId("composer-menu-execution");
};
const openChoices = async () => fireEvent.click(await openEntry());
const local = () => screen.findByTestId("execution-env-option-desktop");
const waitForClose = () => waitFor(() => expect(screen.queryByTestId("composer-plus-menu-content")).toBeNull());
const choose = async (testId: string) => {
  fireEvent.click(await screen.findByTestId(testId));
  await waitForClose();
};

describe("会话运行位置", () => {
  it("桌面端新对话在本机就绪时默认本机；显式选云端后，之后的新对话也从云端开始", async () => {
    ua(NATIVE_UA);
    vi.mocked(api.getDesktopDevices).mockResolvedValue({ ...NATIVE_READY, devices: [PC] });
    const app = render(<SessionComposer />);
    await waitFor(() => expect(sessionDevice("42", "draft")).toBe("pc"));
    const entry = await openEntry();
    expect(entry).toHaveTextContent("本机");
    fireEvent.click(entry);
    await choose("execution-env-option-cloud");
    expect(sessionDevice("42", "draft")).toBeNull();
    app.rerender(<SessionComposer sid="next" />);
    const next = await openEntry();
    expect(next).toHaveTextContent("云端");
    fireEvent.click(next);
    expect(sessionDevice("42", "next")).toBeNull();
    // Choosing this computer again restores the local default.
    await choose("execution-env-option-desktop");
    await waitFor(() => expect(sessionDevice("42", "next")).toBe("pc"));
    app.rerender(<SessionComposer sid="third" />);
    await waitFor(() => expect(sessionDevice("42", "third")).toBe("pc"));
  });

  it("0.7 的 folder 状态引导在我的电脑启用，不再要求先授权目录", async () => {
    ua("ClarvyDesktop/0.7.0 (win32; x64) ClarvyLocal/1");
    vi.mocked(api.getDesktopDevices).mockResolvedValue({
      ...NATIVE_READY, devices: [{ ...PC, local_only: true }],
      native_local: { ...NATIVE_READY.native_local!, state: "folder" },
    });
    selectSessionDevice("42", "draft", "pc");
    render(<SessionComposer status />);
    const enable = await screen.findByRole("button", { name: "去启用" });
    expect(screen.getByTestId("execution-status-bar")).toHaveTextContent("启用这台电脑");
    expect(screen.queryByRole("button", { name: "选择文件夹" })).toBeNull();
    fireEvent.click(enable);
    expect(manage).toHaveBeenCalledOnce();
    await openChoices();
    const option = await local();
    expect(option).toBeDisabled();
    expect(option).toHaveTextContent("请在「我的电脑」里启用这台电脑");
    fireEvent.click(screen.getByTestId("execution-env-enable-local-host"));
    expect(manage).toHaveBeenCalledTimes(2);
    manage.mockClear();
  });

  it("0.6 的 folder 状态保留原有文件夹入口", async () => {
    ua("ClarvyDesktop/0.6.2 (win32; x64) ClarvyLocal/1");
    vi.mocked(api.getDesktopDevices).mockResolvedValue({
      ...NATIVE_READY, devices: [PC], native_local: { ...NATIVE_READY.native_local!, state: "folder" },
    });
    selectSessionDevice("42", "draft", "pc");
    render(<SessionComposer status />);
    expect(await screen.findByRole("button", { name: "选择文件夹" })).toBeVisible();
    expect(screen.getByTestId("execution-status-bar")).toHaveTextContent("选择项目文件夹后");
    expect(screen.queryByRole("button", { name: "去启用" })).toBeNull();
  });

  it("本机还没选文件夹 / 服务端未开放时新对话直接在云端，可以发送，不被拦截", async () => {
    ua(NATIVE_UA);
    vi.mocked(api.getDesktopDevices).mockResolvedValue({
      ...PAIRED_DESKTOP_DEVICES, devices: [PC], native_local: { account: "42", version: 1, state: "folder", device_id: "pc" },
    });
    const app = render(<SessionComposer />);
    const entry = await openEntry();
    expect(entry).toHaveTextContent("云端");
    expect(entry).toHaveAttribute("data-execution-env", "cloud");
    expect(sessionDevice("42", "draft")).toBeNull();
    fireEvent.click(entry);
    const option = await local();
    expect(option).toBeDisabled();
    expect(option).toHaveTextContent("选择项目文件夹后即可使用");
    fireEvent.keyDown(document.activeElement!, { key: "Escape" });

    // Folder chosen later: only a draft nobody touched picks the computer up.
    vi.mocked(api.getDesktopDevices).mockResolvedValue({ ...NATIVE_READY, devices: [PC] });
    window.dispatchEvent(new Event("clarvy:devices-changed"));
    await waitFor(() => expect(sessionDevice("42", "draft")).toBe("pc"));

    app.unmount();
    resetDesktopExecutionEnvStoreForTest();
    vi.mocked(api.getDesktopDevices).mockResolvedValue({ ...PAIRED_DESKTOP_DEVICES, local_mode_available: false, devices: [] });
    const reads = vi.mocked(api.getDesktopDevices).mock.calls.length;
    render(<SessionComposer sid="maint" />);
    await waitFor(() => expect(api.getDesktopDevices).toHaveBeenCalledTimes(reads + 1));
    await act(async () => {});
    await openPlus();
    expect(screen.queryByTestId("composer-menu-execution")).toBeNull();
    expect(sessionDevice("42", "maint")).toBeNull();
  });

  it("Windows 草稿未选择本机时也能从 starting 恢复：就绪通知丢失，无需重新打开菜单", async () => {
    ua(NATIVE_UA);
    const read = vi.mocked(api.getDesktopDevices);
    read.mockResolvedValue({ ...NATIVE_READY, devices: [PC] });
    selectSessionDevice("42", "draft", null);
    render(<SessionComposer />);
    await openChoices();
    const option = await local();
    expect(option).toHaveTextContent("在线");
    vi.useFakeTimers();
    try {
      read.mockResolvedValue({ ...NATIVE_READY, devices: [PC],
        native_local: { ...NATIVE_READY.native_local!, state: "starting" } });
      await act(async () => { window.dispatchEvent(new Event("clarvy:devices-changed")); });
      expect(option).toHaveTextContent("连接中");
      expect(option).toBeDisabled();
      read.mockResolvedValue({ ...NATIVE_READY, devices: [PC] });
      await act(async () => { await vi.advanceTimersByTimeAsync(2_000); });
      expect(option).toHaveTextContent("在线");
      expect(option).toBeEnabled();
      expect(sessionDevice("42", "draft")).toBeNull();
      const reads = read.mock.calls.length;
      await act(async () => { await vi.advanceTimersByTimeAsync(60_000); });
      expect(read).toHaveBeenCalledTimes(reads);
    } finally { vi.useRealTimers(); }
  });

  it("在线但启动一直未完成：即使未选中本机，也在 30 秒后结束等待并可排查；迟到的就绪通知仍生效", async () => {
    ua(NATIVE_UA);
    const read = vi.mocked(api.getDesktopDevices);
    read.mockResolvedValue({ ...NATIVE_READY, devices: [PC],
      native_local: { ...NATIVE_READY.native_local!, state: "folder" } });
    render(<SessionComposer />);
    await openChoices();
    const option = await local();
    vi.useFakeTimers();
    try {
      read.mockResolvedValue({ ...NATIVE_READY, devices: [PC],
        native_local: { ...NATIVE_READY.native_local!, state: "starting" } });
      await act(async () => { window.dispatchEvent(new Event("clarvy:devices-changed")); });
      const before = read.mock.calls.length;
      await act(async () => { await vi.advanceTimersByTimeAsync(30_000); });
      expect(option).not.toHaveTextContent("连接中");
      expect(option).toHaveTextContent("启动超时");
      expect(option).toBeDisabled();
      expect(screen.getByTestId("execution-env-enable-local-host")).toHaveTextContent("检查连接");
      const reads = read.mock.calls.length;
      expect(reads - before).toBeLessThanOrEqual(5);
      await act(async () => { await vi.advanceTimersByTimeAsync(90_000); });
      expect(read).toHaveBeenCalledTimes(reads);
      read.mockResolvedValue({ ...NATIVE_READY, devices: [PC] });
      await act(async () => { window.dispatchEvent(new Event("clarvy:devices-changed")); });
      expect(option).toHaveTextContent("在线");
      expect(option).toBeEnabled();
      expect(sessionDevice("42", "draft")).toBe("pc");
    } finally { vi.useRealTimers(); }
  });

  it.each([
    ["failed", "启动失败"], ["paused", "已暂停"], ["revoked", "授权已撤销"],
    ["limit", "已达上限"], ["unavailable", "暂不可用"],
  ] as const)("本机已上报 %s，不能因为隧道仍在线而显示连接中", async (state, badge) => {
    ua(NATIVE_UA);
    vi.mocked(api.getDesktopDevices).mockResolvedValue({ ...NATIVE_READY,
      native_local: { ...NATIVE_READY.native_local!, state } });
    render(<SessionComposer />);
    await openChoices();
    const [remote, here] = await screen.findAllByTestId("execution-env-option-desktop");
    expect(here).toBeDisabled();
    expect(here).toHaveTextContent(badge);
    expect(here).not.toHaveTextContent("连接中");
    expect(remote).toBeEnabled();
    expect(screen.getByTestId("execution-env-enable-local-host")).toHaveTextContent("检查连接");
  });

  it("本机报告 ready 但服务端已离线，不无限提示正在连接，也不自动切换云端", async () => {
    ua(NATIVE_UA);
    selectSessionDevice("42", "draft", "pc");
    vi.mocked(api.getDesktopDevices).mockResolvedValue({ ...NATIVE_READY, devices: [{ ...PC, online: false }] });
    render(<SessionComposer status />);
    await openChoices();
    expect(await local()).toBeDisabled();
    expect(screen.getByTestId("execution-status-bar")).toHaveTextContent("离线");
    expect(sessionDevice("42", "draft")).toBe("pc");
  });

  it("另一台电脑切换模式期间收到本机就绪事件：写完立即补读一次，不能丢通知或覆盖写入", async () => {
    ua(NATIVE_UA);
    const read = vi.mocked(api.getDesktopDevices);
    read.mockResolvedValue({ ...NATIVE_READY, native_local: { ...NATIVE_READY.native_local!, state: "starting" } });
    const { result } = renderHook(() => useSessionExecution(auth, "42", "existing", () => true));
    await waitFor(() => expect(result.current.loaded).toBe(true));
    const before = read.mock.calls.length;
    vi.spyOn(api, "setDesktopRoutingMode").mockImplementationOnce(async () => {
      read.mockResolvedValue({ ...NATIVE_READY, devices: [{ ...MAC, routing_mode: "cloud" }, PC] });
      window.dispatchEvent(new Event("clarvy:devices-changed"));
      window.dispatchEvent(new Event("clarvy:devices-changed"));
      expect(read).toHaveBeenCalledTimes(before);
      return { ok: true, mode: "cloud", has_device: true, device_id: MAC.id };
    });
    await act(async () => { await result.current.setDeviceRoutingMode("cloud", MAC.id); });
    expect(read).toHaveBeenCalledTimes(before + 1);
    expect(result.current.nativeLocal?.state).toBe("ready");
    expect(result.current.deviceUsable(PC)).toBe(true);
    expect(result.current.devices[0]!.routing_mode).toBe("cloud");
  });

  it("等待本机时切换账号，不得用旧账号的定时器发起请求", async () => {
    ua(NATIVE_UA);
    const read = vi.mocked(api.getDesktopDevices);
    read.mockResolvedValue({ ...NATIVE_READY, devices: [PC],
      native_local: { ...NATIVE_READY.native_local!, state: "starting" } });
    vi.useFakeTimers();
    try {
      const app = render(<SessionComposer draft={false} />);
      await act(async () => {});
      expect(read).toHaveBeenCalledTimes(1);
      app.rerender(<SessionComposer uid="43" draft={false} />);
      await act(async () => { await vi.advanceTimersByTimeAsync(60_000); });
      expect(read).toHaveBeenCalledTimes(1);
    } finally { vi.useRealTimers(); }
  });

  it("已有对话保持原来的运行位置：不会被钉到本机，也不能原地切换，只能新建对话继续", async () => {
    ua(NATIVE_UA);
    vi.mocked(api.getDesktopDevices).mockResolvedValue(NATIVE_READY);
    render(<SessionComposer sid="old-cloud" draft={false} />);
    const entry = await openEntry();
    expect(entry).toHaveTextContent("云端");
    expect(sessionDevice("42", "old-cloud")).toBeNull();
    fireEvent.click(entry);
    expect(await screen.findByTestId("execution-env-locked")).toHaveTextContent("此对话在「云端」运行");
    expect(screen.queryByTestId("execution-env-option-cloud")).toBeNull();
    expectNoToolbarPicker();
    const toLocal = screen.getAllByTestId("execution-env-handoff-desktop");
    expect(toLocal.map((b) => b.textContent)).toEqual(["在「MacBook-Pro」新建对话继续", "在这台电脑新建对话继续"]);
    fireEvent.click(toLocal[1]!);
    expect(handoff).toHaveBeenCalledWith("pc");
    expect(sessionDevice("42", "old-cloud")).toBeNull();
  });

  it("新建续接会话按交接目标起步，不受默认值影响", async () => {
    ua(NATIVE_UA);
    vi.mocked(api.getDesktopDevices).mockResolvedValue(NATIVE_READY);
    queueExecutionHandoff("42", null);
    const app = render(<SessionComposer sid="continued" />);
    await waitFor(() => expect(localStorage.getItem(JSON.stringify(["clarvy.execution.v1", "42", "continued"]))).toBe("cloud"));
    expect(await openEntry()).toHaveTextContent("云端");
    app.rerender(<SessionComposer sid="later" />);
    await waitFor(() => expect(sessionDevice("42", "later")).toBe("pc"));
  });

  it("云端项目不会意外使用这台电脑上无关的最后一个工作目录", async () => {
    ua(NATIVE_UA);
    vi.mocked(api.getDesktopDevices).mockResolvedValue(NATIVE_READY);
    const { result } = renderHook(() => useSessionExecution(auth, "42", "cloud-project", () => true,
      { draft: true, projectId: "cloud" }));
    await waitFor(() => expect(result.current.loaded).toBe(true));
    expect(result.current.executionEnv).toBe("cloud");
    expect(result.current.awaitingConfirmation).toBe(false);
    expect(sessionDevice("42", "cloud-project")).toBeNull();
  });

  it("未拿到绑定记录或暂时不能切换时，不把本地项目的第一条消息误发到云端", async () => {
    let resolve!: (data: DesktopDevicesResponse) => void;
    vi.mocked(api.getDesktopDevices).mockReturnValue(new Promise(r => { resolve = r; }));
    let canChange = false;
    const { result, rerender } = renderHook(() => useSessionExecution(auth, "42", "waiting", () => canChange,
      { draft: true, projectId: "local" }));
    expect(result.current.awaitingConfirmation).toBe(true);
    await act(async () => resolve({ ...NATIVE_READY,
      devices: [{ ...PC, project_roots: [{ project_id: "local", folder_name: "site", path: "site" }] }],
    }));
    expect(result.current.awaitingConfirmation).toBe(true);
    canChange = true;
    rerender();
    await waitFor(() => expect(result.current.deviceId).toBe("pc"));
    expect(result.current.awaitingConfirmation).toBe(false);
  });

  it("初次获取项目绑定失败时不把草稿静默发到云端，但仍可手动改用云端", async () => {
    vi.mocked(api.getDesktopDevices).mockRejectedValueOnce(new Error("offline"));
    const { result } = renderHook(() => useSessionExecution(auth, "42", "unverified", () => true,
      { draft: true, projectId: "local" }));
    await waitFor(() => expect(result.current.loadFailed).toBe(true));
    expect(result.current.awaitingConfirmation).toBe(true);
    expect(result.current.localMessage).toContain("无法确认项目");
    await act(async () => { await result.current.switchExecutionEnv("cloud"); });
    expect(result.current.awaitingConfirmation).toBe(false);
  });

  it("新版运行位置中的打开项目与侧栏使用同一个原生选目录入口", async () => {
    ua("ClarvyDesktop/0.6.2 (win32; x64) ClarvyLocal/1");
    vi.mocked(api.getDesktopDevices).mockResolvedValue(NATIVE_READY);
    const open = vi.spyOn(window, "open").mockReturnValue(null);
    render(<SessionComposer />);
    await waitFor(() => expect(sessionDevice("42", "draft")).toBe("pc"));
    await openChoices();
    fireEvent.click(await screen.findByText("打开项目文件夹"));
    expect(open).toHaveBeenCalledWith("/__desktop/open-folder-project", "_blank");
  });

  it("项目绑定了某台电脑上的文件夹时，项目内新对话默认在那台电脑运行", async () => {
    ua("Chrome/136");
    vi.mocked(api.getDesktopDevices).mockResolvedValue({
      ...PAIRED_DESKTOP_DEVICES,
      devices: [MAC, { ...PC, project_roots: [{ project_id: "proj-1", folder_name: "site", path: "C:\\site" }] }],
    });
    const app = render(<SessionComposer sid="p1" projectId="proj-1" />);
    await waitFor(() => expect(sessionDevice("42", "p1")).toBe("pc"));
    app.rerender(<SessionComposer sid="p2" projectId="other" />);
    expect(await openEntry()).toHaveTextContent("云端");
    expect(sessionDevice("42", "p2")).toBeNull();
  });

  it.each([
    "Mobile/15E148 Safari/604.1 (iPhone)",
    "Chrome/136",
    "Electron/43 ClarvyDesktop/0.5.3 (darwin; arm64)",
  ])("%s: 云端与本机只从＋菜单选择，底栏不重复，不改账号级设备连接", async agent => {
    ua(agent);
    const globalWrite = vi.spyOn(api, "setDesktopRoutingMode");
    const view = render(<SessionComposer />);
    const cloud = await openEntry();
    expect(cloud).toHaveTextContent("运行位置");
    expect(cloud).toHaveTextContent("云端");
    expectNoToolbarPicker();
    fireEvent.click(cloud);
    expect(await screen.findByTestId("execution-env-option-cloud")).toHaveAttribute("aria-checked", "true");
    await choose("execution-env-option-desktop");
    expect(sessionDevice("42", "draft")).toBe("dev-1");
    expect(screen.queryByText("MacBook-Pro")).toBeNull();
    expectNoToolbarPicker();
    view.rerender(<SessionComposer sid="second" />);
    expect(await openEntry()).toHaveTextContent("云端");
    view.rerender(<SessionComposer />);
    const device = screen.getByTestId("composer-menu-execution");
    expect(device).toHaveTextContent("MacBook-Pro");
    expect(screen.getByTestId("execution-env-status-dot")).toHaveAttribute("data-online", "true");
    fireEvent.click(device);
    expect(await local()).toHaveAttribute("aria-checked", "true");
    await choose("execution-env-option-cloud");
    expect(sessionDevice("42", "draft")).toBeNull();
    expect(await openEntry()).toHaveTextContent("云端");
    expect(globalWrite).not.toHaveBeenCalled();
  });

  it("网页端没有绑定电脑时，＋菜单也不显示运行环境", async () => {
    ua("Chrome/136");
    vi.mocked(api.getDesktopDevices).mockResolvedValue({ ...PAIRED_DESKTOP_DEVICES, devices: [] });
    render(<SessionComposer />);
    await waitFor(() => expect(api.getDesktopDevices).toHaveBeenCalled());
    await Promise.resolve();
    await openPlus();
    expect(screen.queryByTestId("composer-menu-execution")).toBeNull();
    expectNoToolbarPicker();
  });

  it("「仅限该电脑」显示为中性状态，不报离线", async () => {
    ua("Chrome/136");
    vi.mocked(api.getDesktopDevices).mockResolvedValue({
      ...PAIRED_DESKTOP_DEVICES, devices: [{ ...MAC, online: false, local_only: true }],
    });
    render(<SessionComposer />);
    await openChoices();
    const option = await local();
    expect(option).toBeDisabled();
    expect(option).toHaveTextContent("仅限该电脑");
    expect(option).not.toHaveTextContent("离线");
  });

  it.each(["offline", "maintenance", "revoked", "unconfirmed"])("%s: 草稿保留原电脑并说明原因，显式改用云端才释放", async reason => {
    ua("Chrome/136");
    selectSessionDevice("42", "draft", "dev-1");
    const read = vi.mocked(api.getDesktopDevices);
    if (reason === "unconfirmed") read.mockRejectedValue(new Error("offline"));
    else read.mockResolvedValue({ ...PAIRED_DESKTOP_DEVICES, kill_switch: reason === "maintenance",
      devices: reason === "revoked" ? [] : [{ ...MAC, online: reason !== "offline" }] });
    render(<SessionComposer status />);
    const message = {
      offline: "「MacBook-Pro」当前离线，消息不会自动发往云端。",
      maintenance: "本机执行临时维护中，消息不会自动发往云端。",
      revoked: "原来的电脑已解绑，这个对话无法继续在那台电脑上运行。",
      unconfirmed: "暂时无法获取电脑状态。",
    }[reason]!;
    expect(await screen.findByTestId("execution-status-bar")).toHaveTextContent(message);
    expect(await openEntry()).toHaveAttribute("data-execution-env", "desktop");
    expect(screen.getByTestId("execution-env-status-dot")).toHaveAttribute("data-online", "false");
    fireEvent.keyDown(document.activeElement!, { key: "Escape" });
    await waitForClose();
    fireEvent.click(screen.getByTestId("execution-status-to-cloud"));
    await waitFor(() => expect(sessionDevice("42", "draft")).toBeNull());
    expect(screen.queryByTestId("execution-status-bar")).toBeNull();
  });

  it("已有本机对话离线时，状态条给出「在云端新建对话继续」而不是原地切换", async () => {
    ua("Chrome/136");
    selectSessionDevice("42", "busy-local", "dev-1");
    vi.mocked(api.getDesktopDevices).mockResolvedValue({ ...PAIRED_DESKTOP_DEVICES, devices: [{ ...MAC, online: false }] });
    render(<SessionComposer sid="busy-local" draft={false} status />);
    const action = await screen.findByTestId("execution-status-to-cloud");
    expect(action).toHaveTextContent("在云端新建对话继续");
    fireEvent.click(action);
    expect(handoff).toHaveBeenCalledWith(null);
    expect(sessionDevice("42", "busy-local")).toBe("dev-1");
  });

  it("运行中锁定，Esc 关闭，管理电脑可用", async () => {
    ua("Chrome/136");
    selectSessionDevice("42", "draft", "dev-1");
    render(<SessionComposer busy />);
    await openChoices();
    expect(await local()).toBeDisabled();
    expect(screen.getByTestId("execution-env-option-cloud")).toBeDisabled();
    fireEvent.keyDown(document.activeElement!, { key: "Escape" });
    const entry = await screen.findByTestId("composer-menu-execution");
    expect(screen.queryByTestId("execution-env-option-cloud")).toBeNull();
    fireEvent.click(entry);
    fireEvent.click(await screen.findByRole("button", { name: "返回上一级" }));
    fireEvent.keyDown(document.activeElement!, { key: "Escape" });
    await waitForClose();
    await openChoices();
    fireEvent.click(await screen.findByText("我的电脑"));
    expect(manage).toHaveBeenCalledOnce();
  });

  it("同名电脑用「系统 · 最近活跃」区分，不展示设备 ID", async () => {
    ua("Chrome/136");
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date("2026-12-14T06:03:00.000Z"));
    try {
      vi.mocked(api.getDesktopDevices).mockResolvedValue({ ...PAIRED_DESKTOP_DEVICES,
        devices: [MAC, { ...MAC, id: "76543210-second", platform: "windows", last_seen_at: "2026-12-12T06:00:00.000Z" }] });
      render(<SessionComposer />);
      await openChoices();
      const choices = await screen.findAllByTestId("execution-env-option-desktop");
      expect(choices[0]).toHaveTextContent("macOS · 3 分钟前活跃");
      expect(choices[1]).toHaveTextContent("Windows · 2 天前活跃");
      expect(choices[1]).not.toHaveTextContent("76543210");
      fireEvent.click(choices[1]!);
      await waitFor(() => expect(sessionDevice("42", "draft")).toBe("76543210-second"));
    } finally {
      vi.useRealTimers();
    }
  });

  it("只有桌面壳可以打开本机工作区", async () => {
    ua("ClarvyDesktop/0.5.3");
    vi.mocked(api.getDesktopDevices).mockResolvedValue({ ...PAIRED_DESKTOP_DEVICES, devices: [] });
    const open = vi.spyOn(window, "open").mockReturnValue(null);
    render(<SessionComposer />);
    await openChoices();
    fireEvent.click(await screen.findByTestId("execution-env-enable-local-host"));
    expect(open).toHaveBeenCalledWith("/__desktop/local-host", "_blank");
  });

  it("项目绑定本机文件夹且电脑离线时，新对话保持绑定该电脑并阻断发送，不静默切回云端；显式选择云端后才切云端", async () => {
    ua("Chrome/136");
    vi.mocked(api.getDesktopDevices).mockResolvedValue({
      ...PAIRED_DESKTOP_DEVICES,
      devices: [
        {
          ...PC,
          online: false,
          project_roots: [{ project_id: "proj-offline", folder_name: "site", path: "C:\\site" }],
        },
      ],
    });
    const { unmount } = render(<SessionComposer sid="p-off-1" projectId="proj-offline" status />);
    await waitFor(() => expect(sessionDevice("42", "p-off-1")).toBe("pc"));
    expect(await screen.findByTestId("execution-status-bar")).toHaveTextContent(
      "「my-pc」当前离线，消息不会自动发往云端。",
    );
    unmount();

    // 显式通过 queueProjectCloudStart 选择云端新建对话时，允许从云端起步
    queueProjectCloudStart("proj-offline");
    render(<SessionComposer sid="p-off-cloud" projectId="proj-offline" status />);
    await waitFor(() =>
      expect(localStorage.getItem(JSON.stringify(["clarvy.execution.v1", "42", "p-off-cloud"]))).toBe("cloud"),
    );
    expect(sessionDevice("42", "p-off-cloud")).toBeNull();
    expect(screen.queryByTestId("execution-status-bar")).toBeNull();
  });
});
