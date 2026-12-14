import "@testing-library/jest-dom/vitest";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  EXECUTION_ENV_CHANGED_EVENT,
  resetDesktopExecutionEnvStoreForTest,
} from "../../hooks/useDesktopExecutionEnv";
import { api } from "../../lib/api";
import { createMemoryAuthSession } from "../../lib/authSession";
import { ToastProvider } from "../ui";
import { ConnectionStatusBanner, isDesktopOfflineBanner } from "./ConnectionStatusBanner";

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  resetDesktopExecutionEnvStoreForTest();
});

describe("ConnectionStatusBanner", () => {
  it("连接中（无重试操作）渲染为居中轻盈胶囊与 polite status", () => {
    render(<ConnectionStatusBanner banner={{ tone: "info", text: "连接中…" }} />);

    const status = screen.getByRole("status");
    expect(status).toHaveTextContent("连接中…");
    expect(status).toHaveAttribute("data-variant", "pill");
    expect(status).toHaveAttribute("data-tone", "info");
    expect(screen.queryByRole("button", { name: "立即重连" })).toBeNull();
  });

  it("浏览器离线（warning 且不可手动重连）渲染为 warning 胶囊且不渲染重连按钮", () => {
    render(
      <ConnectionStatusBanner
        banner={{ tone: "warning", text: "网络已断开，恢复后自动重连" }}
        canRetryConnect={false}
      />,
    );

    const alert = screen.getByRole("alert");
    expect(alert).toHaveTextContent("网络已断开，恢复后自动重连");
    expect(alert).toHaveAttribute("data-variant", "pill");
    expect(alert).toHaveAttribute("data-tone", "warning");
    expect(screen.queryByRole("button", { name: "立即重连" })).toBeNull();
  });

  it("已断线且支持手动重连时渲染圆角悬浮卡与药丸「立即重连」按钮", () => {
    const onRetry = vi.fn();
    render(
      <ConnectionStatusBanner
        banner={{ tone: "warning", text: "4 秒后重连…" }}
        canRetryConnect
        onRetryConnect={onRetry}
      />,
    );

    const alert = screen.getByRole("alert");
    expect(alert).toHaveTextContent("4 秒后重连…");
    expect(alert).toHaveAttribute("data-variant", "card");

    const retryBtn = screen.getByRole("button", { name: "立即重连" });
    expect(retryBtn.className).toContain("rounded-full");
    expect(retryBtn.className).toContain("[@media(hover:none)]:min-h-11");
    expect(retryBtn.className).toContain("focus-visible:ring-2");

    fireEvent.click(retryBtn);
    expect(onRetry).toHaveBeenCalledTimes(1);
  });

  it("desktop_offline（即使首连为 info 态）渲染高质感警告恢复横幅与一键切回云端按钮", () => {
    const onSwitchToCloud = vi.fn();
    const onRetry = vi.fn();
    const banner = { tone: "info" as const, text: "桌面端未在线 · 5 秒后重试…" };
    expect(isDesktopOfflineBanner(banner)).toBe(true);
    expect(isDesktopOfflineBanner({ tone: "warning", text: "4 秒后重连…" })).toBe(false);

    render(
      <ConnectionStatusBanner
        banner={banner}
        canRetryConnect
        onRetryConnect={onRetry}
        onSwitchToCloud={onSwitchToCloud}
      />,
    );

    const alert = screen.getByRole("alert");
    expect(alert).toHaveAttribute("data-variant", "card");
    expect(alert).toHaveAttribute("data-tone", "warning");
    expect(alert).toHaveAttribute("data-desktop-offline", "true");
    expect(alert).toHaveTextContent("桌面端未在线 · 5 秒后重试…");

    const switchBtn = screen.getByRole("button", {
      name: /本地电脑已离线 · 切回云端继续对话/,
    });
    fireEvent.click(switchBtn);
    expect(onSwitchToCloud).toHaveBeenCalledTimes(1);

    fireEvent.click(screen.getByRole("button", { name: "立即重连" }));
    expect(onRetry).toHaveBeenCalledTimes(1);
  });

  it("切回云端进行中按钮禁用并显示切换中文案", () => {
    render(
      <ConnectionStatusBanner
        banner={{ tone: "warning", text: "桌面端未在线" }}
        onSwitchToCloud={() => {}}
        switchingToCloud
      />,
    );

    const switchBtn = screen.getByRole("button", { name: /正在切回云端/ });
    expect(switchBtn).toBeDisabled();
  });

  it("传入 auth 且未传自定义回调时通过 useDesktopExecutionEnv 切回云端并派发同步事件", async () => {
    vi.spyOn(navigator, "userAgent", "get").mockReturnValue("ClarvyDesktop/0.5.2 (win32; x64)");
    const auth = createMemoryAuthSession(() => {}, "tok-banner");
    vi.spyOn(api, "getDesktopDevices").mockResolvedValue({
      local_mode_available: true,
      kill_switch: false,
      active_routing_mode: "desktop",
      devices: [],
    });
    const setModeSpy = vi
      .spyOn(api, "setDesktopRoutingMode")
      .mockResolvedValue({ ok: true, mode: "cloud", has_device: true, device_id: "dev-1" });
    const onRetry = vi.fn();
    const events: CustomEvent[] = [];
    const listener = (e: Event) => events.push(e as CustomEvent);
    window.addEventListener(EXECUTION_ENV_CHANGED_EVENT, listener);

    try {
      render(
        <ToastProvider>
          <ConnectionStatusBanner
            banner={{ tone: "warning", text: "桌面端未在线 · 3 秒后重试…" }}
            auth={auth}
            canRetryConnect
            onRetryConnect={onRetry}
          />
        </ToastProvider>,
      );

      fireEvent.click(screen.getByRole("button", { name: /本地电脑已离线 · 切回云端继续对话/ }));
      await waitFor(() => expect(setModeSpy).toHaveBeenCalledWith(auth, "cloud"));
      await waitFor(() => expect(onRetry).toHaveBeenCalledTimes(1));
      expect(events).toHaveLength(1);
      expect(events[0]?.detail).toMatchObject({ mode: "cloud" });
    } finally {
      window.removeEventListener(EXECUTION_ENV_CHANGED_EVENT, listener);
    }
  });
});
