import "@testing-library/jest-dom/vitest";
import { cleanup, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { resetDesktopReleaseCacheForTest } from "../hooks/useDesktopRelease";
import { api, type DesktopReleaseLatest } from "../lib/api";
import { AuthGate } from "./AuthGate";
import { DesktopDownloadLink } from "./DesktopDownloadLink";
import { Landing } from "./Landing";

const RELEASE: DesktopReleaseLatest = {
  version: "0.5.0",
  configured: true,
  releasePageUrl: "https://github.com/dream-star-end/openclaude/releases/latest",
  publishedAt: null,
  notes: "",
  platforms: {
    "win32-x64": {
      url: "https://downloads.congjianai.com/Clarvy-Setup-0.5.0-x64.exe",
      fileName: "Clarvy-Setup-0.5.0-x64.exe",
      sha256: null,
      size: null,
      signed: false,
    },
  },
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

describe("DesktopDownloadLink 与 Landing / AuthGate 入口", () => {
  test("Landing 与 AuthGate 展示克制的 Windows 桌面版轻入口并直连安装包", async () => {
    vi.spyOn(api, "getDesktopReleaseLatest").mockResolvedValue(RELEASE);
    vi.spyOn(api, "listOrgPlansPublic").mockResolvedValue([]);

    const { unmount } = render(
      <Landing
        theme="light"
        onCycleTheme={() => {}}
        onStart={() => {}}
        onLogin={() => {}}
        onCreateOrg={() => {}}
      />,
    );

    const heroLink = await screen.findByTestId("landing-hero-desktop-download");
    expect(heroLink).toHaveAttribute(
      "href",
      "https://downloads.congjianai.com/Clarvy-Setup-0.5.0-x64.exe",
    );
    expect(heroLink).toHaveTextContent("下载 Windows 桌面版");
    expect(heroLink).toHaveTextContent("v0.5.0");

    const footerLink = await screen.findByTestId("landing-footer-desktop-download");
    expect(footerLink).toHaveAttribute(
      "href",
      "https://downloads.congjianai.com/Clarvy-Setup-0.5.0-x64.exe",
    );
    unmount();

    render(
      <AuthGate
        theme="light"
        onCycleTheme={() => {}}
        onLogin={() => {}}
        turnstileBypass={true}
      />,
    );
    const authLink = await screen.findByTestId("auth-desktop-download");
    expect(authLink.tagName).toBe("A");
    expect(authLink).toHaveAttribute(
      "href",
      "https://downloads.congjianai.com/Clarvy-Setup-0.5.0-x64.exe",
    );
    expect(authLink).toHaveTextContent("下载 Windows 桌面版");
  });

  test("已在桌面壳内运行时静默隐藏下载入口", () => {
    Object.defineProperty(navigator, "userAgent", {
      value: "Mozilla/5.0 Electron/43.0.0 ClarvyDesktop/0.5.2 (win32; x64)",
      configurable: true,
    });
    const spy = vi.spyOn(api, "getDesktopReleaseLatest").mockResolvedValue(RELEASE);

    render(<DesktopDownloadLink variant="auth-gate" />);
    expect(screen.queryByTestId("auth-desktop-download")).toBeNull();
    expect(spy).not.toHaveBeenCalled();
  });

  test("接口不可用时静默不渲染死链", async () => {
    vi.spyOn(api, "getDesktopReleaseLatest").mockRejectedValue(new Error("offline"));
    render(<DesktopDownloadLink variant="landing-hero" />);
    await Promise.resolve();
    expect(screen.queryByTestId("landing-hero-desktop-download")).toBeNull();
  });
});
