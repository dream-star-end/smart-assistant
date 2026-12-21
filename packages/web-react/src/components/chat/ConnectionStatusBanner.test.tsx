import "@testing-library/jest-dom/vitest";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { api } from "../../lib/api";
import { ConnectionStatusBanner, isDesktopOfflineBanner } from "./ConnectionStatusBanner";

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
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

  it("desktop_offline 只被识别交给本机状态条，横幅自身不再改写电脑的本机服务", () => {
    const setModeSpy = vi.spyOn(api, "setDesktopRoutingMode");
    const banner = { tone: "info" as const, text: "桌面端未在线 · 5 秒后重试…" };
    expect(isDesktopOfflineBanner(banner)).toBe(true);
    expect(isDesktopOfflineBanner({ tone: "warning", text: "4 秒后重连…" })).toBe(false);

    const onRetry = vi.fn();
    render(<ConnectionStatusBanner banner={banner} canRetryConnect onRetryConnect={onRetry} />);

    expect(screen.queryByRole("button", { name: /切回云端/ })).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "立即重连" }));
    expect(onRetry).toHaveBeenCalledTimes(1);
    expect(setModeSpy).not.toHaveBeenCalled();
  });
});
