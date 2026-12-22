import "@testing-library/jest-dom/vitest";
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, test, vi } from "vitest";
import { NATIVE_AUTH_FAILED_EVENT } from "../lib/desktopClientEnv";
import { DesktopAuthScreen } from "./DesktopAuthScreen";

const originalUserAgent = navigator.userAgent;

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  Object.defineProperty(navigator, "userAgent", {
    value: originalUserAgent,
    configurable: true,
  });
});

describe("DesktopAuthScreen", () => {
  test("展示 Codex 风格欢迎屏、触发浏览器授权等待态、支持重新打开与取消、切换服务器与切邮箱登录", () => {
    Object.defineProperty(navigator, "userAgent", {
      value: "Mozilla/5.0 Electron/43.0.0 ClarvyDesktop/0.5.0 (win32; x64)",
      configurable: true,
    });
    const openSpy = vi.spyOn(window, "open").mockReturnValue(null);
    const onUseEmailPassword = vi.fn();

    render(
      <DesktopAuthScreen
        theme="light"
        onCycleTheme={vi.fn()}
        onUseEmailPassword={onUseEmailPassword}
      />,
    );

    expect(screen.getByRole("heading", { name: "登录从简桌面版" })).toBeInTheDocument();
    expect(
      screen.getByText("登录账号，继续你的对话与本地项目。"),
    ).toBeInTheDocument();
    expect(screen.queryByText(/本机文件需单独授权/)).toBeNull();
    expect(screen.getByTestId("desktop-auth-version")).toHaveTextContent("v0.5.0");
    expect(screen.getByTestId("desktop-auth-host")).toHaveTextContent(location.host || "claudeai.chat");
    expect(screen.queryByRole("button", { name: "返回首页" })).toBeNull();
    expect(screen.queryByTestId("auth-desktop-download")).toBeNull();

    // 点击主 CTA 触发浏览器 PKCE 登录并进入等待态
    fireEvent.click(screen.getByRole("button", { name: "在浏览器中登录" }));
    expect(openSpy).toHaveBeenCalledWith("/__desktop/auth/browser-login", "_blank");
    expect(screen.getByTestId("desktop-browser-login-waiting")).toHaveTextContent(
      "正在等待浏览器授权…",
    );

    // 等待态点击「重新打开浏览器」再次触发
    fireEvent.click(screen.getByRole("button", { name: "重新打开浏览器" }));
    expect(openSpy).toHaveBeenCalledTimes(2);
    expect(openSpy).toHaveBeenLastCalledWith("/__desktop/auth/browser-login", "_blank");

    // 点击「取消」回到默认按钮
    fireEvent.click(screen.getByRole("button", { name: "返回登录" }));
    expect(screen.queryByTestId("desktop-browser-login-waiting")).toBeNull();
    expect(screen.getByRole("button", { name: "在浏览器中登录" })).toBeInTheDocument();

    // 点击「切换服务器」触发 /__desktop/settings
    fireEvent.click(screen.getByRole("button", { name: "切换服务器" }));
    expect(openSpy).toHaveBeenLastCalledWith("/__desktop/settings", "_blank");

    // 点击次级折叠入口「改用邮箱密码登录」
    fireEvent.click(screen.getByRole("button", { name: "改用邮箱密码登录" }));
    expect(onUseEmailPassword).toHaveBeenCalledTimes(1);
  });

  test("浏览器没有回跳时，超时后可重新登录", () => {
    vi.useFakeTimers();
    try {
      Object.defineProperty(navigator, "userAgent", { value: "ClarvyDesktop/0.5.2", configurable: true });
      vi.spyOn(window, "open").mockReturnValue(null);
      render(<DesktopAuthScreen theme="light" onCycleTheme={vi.fn()} onUseEmailPassword={vi.fn()} />);
      fireEvent.click(screen.getByTestId("desktop-browser-login-btn"));
      act(() => vi.advanceTimersByTime(300_000));
      expect(screen.queryByTestId("desktop-browser-login-waiting")).toBeNull();
      expect(screen.getByText(/还没收到浏览器确认/)).toBeInTheDocument();
      expect(screen.getByTestId("desktop-browser-login-btn")).toBeEnabled();
    } finally {
      vi.useRealTimers();
    }
  });

  test("存在恢复会话报错时展示告警与重试恢复登录按钮", () => {
    Object.defineProperty(navigator, "userAgent", {
      value: "Mozilla/5.0 Electron/43.0.0 ClarvyDesktop/0.5.0 (darwin; arm64)",
      configurable: true,
    });
    const onRetrySession = vi.fn();

    render(
      <DesktopAuthScreen
        theme="dark"
        onCycleTheme={vi.fn()}
        onUseEmailPassword={vi.fn()}
        error="登录状态恢复失败，请检查网络后重试"
        onRetrySession={onRetrySession}
      />,
    );

    expect(screen.getByText("登录状态恢复失败，请检查网络后重试")).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "重试恢复登录状态" }));
    expect(onRetrySession).toHaveBeenCalledTimes(1);
  });

  test("收到宿主 clarvy:native-auth-failed 事件时立即结束等待态并展示对应失败提示，不空转 5 分钟", () => {
    Object.defineProperty(navigator, "userAgent", {
      value: "Mozilla/5.0 Electron/43.0.0 ClarvyDesktop/0.5.3 (darwin; arm64)",
      configurable: true,
    });
    vi.spyOn(window, "open").mockReturnValue(null);

    render(
      <DesktopAuthScreen
        theme="light"
        onCycleTheme={vi.fn()}
        onUseEmailPassword={vi.fn()}
      />,
    );

    fireEvent.click(screen.getByTestId("desktop-browser-login-btn"));
    expect(screen.getByTestId("desktop-browser-login-waiting")).toBeInTheDocument();

    act(() => {
      window.dispatchEvent(
        new CustomEvent(NATIVE_AUTH_FAILED_EVENT, { detail: { code: "access_denied" } }),
      );
    });
    expect(screen.queryByTestId("desktop-browser-login-waiting")).toBeNull();
    expect(screen.getByText(/已取消浏览器授权/)).toBeInTheDocument();
    expect(screen.getByTestId("desktop-browser-login-btn")).toBeEnabled();

    // web-session 注入失败也立即回弹并提示
    fireEvent.click(screen.getByTestId("desktop-browser-login-btn"));
    expect(screen.getByTestId("desktop-browser-login-waiting")).toBeInTheDocument();
    act(() => {
      window.dispatchEvent(
        new CustomEvent(NATIVE_AUTH_FAILED_EVENT, { detail: { code: "web-session-failed" } }),
      );
    });
    expect(screen.queryByTestId("desktop-browser-login-waiting")).toBeNull();
    expect(screen.getByText(/同步桌面登录状态失败/)).toBeInTheDocument();
  });
});
