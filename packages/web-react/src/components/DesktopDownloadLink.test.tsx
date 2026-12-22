import "@testing-library/jest-dom/vitest";
import { cleanup, render, screen, waitFor } from "@testing-library/react";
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
    Object.defineProperty(navigator, "userAgent", {
      value: "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 Chrome/136.0.0.0 Safari/537.36",
      configurable: true,
    });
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
    expect(screen.getByTestId("desktop-download-value-prop")).toHaveTextContent(
      "直接读写电脑本地文件与项目，免反复上传",
    );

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
    expect(screen.getByTestId("desktop-download-value-prop")).toHaveTextContent(
      "直接读写电脑本地文件与项目，免反复上传",
    );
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

  test("macOS 访客在架构未知时并列展示 Apple Silicon 与 Intel .dmg 入口，不推送 .exe", async () => {
    Object.defineProperty(navigator, "userAgent", {
      value: "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 Safari/605.1.15",
      configurable: true,
    });
    vi.spyOn(api, "getDesktopReleaseLatest").mockResolvedValue({
      ...RELEASE,
      version: "0.5.3",
      platforms: {
        ...RELEASE.platforms,
        "darwin-arm64": {
          url: "https://downloads.congjianai.com/Clarvy-0.5.3-arm64.dmg",
          fileName: "Clarvy-0.5.3-arm64.dmg",
          sha256: "a".repeat(64),
          size: 108_000_000,
          signed: true,
        },
        "darwin-x64": {
          url: "https://downloads.congjianai.com/Clarvy-0.5.3-x64.dmg",
          fileName: "Clarvy-0.5.3-x64.dmg",
          sha256: "b".repeat(64),
          size: 110_000_000,
          signed: true,
        },
      },
    });

    const { unmount } = render(<DesktopDownloadLink variant="landing-hero" />);
    const armLink = await screen.findByTestId("landing-hero-desktop-download");
    const intelLink = await screen.findByTestId("landing-hero-desktop-download-intel");
    expect(armLink).toHaveAttribute(
      "href",
      "https://downloads.congjianai.com/Clarvy-0.5.3-arm64.dmg",
    );
    expect(armLink).toHaveTextContent("下载 macOS 版（Apple 芯片）");
    expect(intelLink).toHaveAttribute(
      "href",
      "https://downloads.congjianai.com/Clarvy-0.5.3-x64.dmg",
    );
    expect(intelLink).toHaveTextContent("下载 macOS 版（Intel 芯片）");
    unmount();

    // 当 Chromium Client Hints 确认是 Intel Mac 时直接主推 darwin-x64 .dmg
    const originalUaData = (navigator as Navigator & { userAgentData?: unknown }).userAgentData;
    try {
      Object.defineProperty(navigator, "userAgentData", {
        value: { getHighEntropyValues: async () => ({ architecture: "x86" }) },
        configurable: true,
      });
      render(<DesktopDownloadLink variant="auth-gate" />);
      const intelPrimary = await screen.findByTestId("auth-desktop-download");
      await waitFor(() =>
        expect(intelPrimary).toHaveAttribute(
          "href",
          "https://downloads.congjianai.com/Clarvy-0.5.3-x64.dmg",
        ),
      );
      expect(intelPrimary).toHaveTextContent("下载 macOS 桌面版");
      expect(screen.queryByTestId("auth-desktop-download-intel")).toBeNull();
    } finally {
      Object.defineProperty(navigator, "userAgentData", {
        value: originalUaData,
        configurable: true,
      });
    }
  });

  test("Linux 访客不误推 Windows .exe，改为引导查看 Windows / macOS 桌面版", async () => {
    Object.defineProperty(navigator, "userAgent", {
      value: "Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 Chrome/136.0.0.0 Safari/537.36",
      configurable: true,
    });
    vi.spyOn(api, "getDesktopReleaseLatest").mockResolvedValue(RELEASE);

    render(<DesktopDownloadLink variant="auth-gate" />);
    const link = await screen.findByTestId("auth-desktop-download");
    expect(link).toHaveTextContent("查看 Windows / macOS 桌面版");
    expect(link).toHaveAttribute("href", RELEASE.releasePageUrl);
    expect(link.getAttribute("href")).not.toContain(".exe");
  });
});
