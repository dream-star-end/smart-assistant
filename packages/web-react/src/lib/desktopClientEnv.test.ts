import { cleanup, renderHook } from "@testing-library/react";
import { afterEach, describe, expect, test, vi } from "vitest";
import { useClientEnv } from "../hooks/useClientEnv";
import type { DesktopReleaseLatest } from "./api/desktopApi";
import {
  applyClientEnvRootClasses,
  buildOpenInDesktopUrl,
  desktopDeviceErrorByCode,
  desktopPilotShortcut,
  desktopVersionAtLeast,
  detectVisitorMacArch,
  formatDesktopFileSize,
  getClientEnvironment,
  isNewerDesktopVersion,
  isRunningInDesktopApp,
  isSafeHttpUrl,
  resolveDesktopShellActionPath,
  parseProjectFolderBoundDetail,
  projectFolderErrorMessage,
  resolveDesktopUpdateCapability,
  resolvePlatformDownloads,
  resolveVisitorDownloads,
  resolveWindowsDownload,
  triggerDesktopShellAction,
} from "./desktopClientEnv";
import { registerServiceWorker } from "../registerSW";

const originalUserAgent = navigator.userAgent;

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  Object.defineProperty(navigator, "userAgent", {
    value: originalUserAgent,
    configurable: true,
  });
  document.documentElement.classList.remove(
    "oc-surface-desktop",
    "oc-surface-web",
    "oc-desktop-win32",
    "oc-desktop-darwin",
    "oc-desktop-linux",
  );
});

describe("desktopClientEnv", () => {
  test("only the exact personal tunnel alias can offer an IP installer; no cached cross-site handoff", () => {
    const downloadOrigin = "https://sample.trycloudflare.com";
    const installOrigin = "https://192.0.2.12";
    const release: DesktopReleaseLatest = {
      edition: "personal", installOrigin, downloadOrigin, version: "0.5.4", configured: true,
      releasePageUrl: "", publishedAt: null, notes: "",
      platforms: { "win32-x64": {
        url: "https://cdn.example.org/Clarvy-Setup-0.5.4-x64.exe",
        fileName: "Clarvy-Setup-0.5.4-x64.exe", sha256: "a".repeat(64), signed: false, size: 123,
      } },
    };
    try {
      vi.stubGlobal("location", new URL(downloadOrigin));
      expect(resolveWindowsDownload(release)?.isDirect).toBe(true);
      expect(resolveVisitorDownloads(release).primary?.href).toBe(release.platforms["win32-x64"].url);
      expect(resolvePlatformDownloads({ ...release, installOrigin: "https://claudeai.chat" })).toBeNull();
      vi.stubGlobal("location", new URL("https://other.trycloudflare.com"));
      expect(resolvePlatformDownloads(release)).toBeNull();
      vi.stubGlobal("location", new URL(installOrigin));
      expect(resolveWindowsDownload(release)?.isDirect).toBe(true);
    } finally {
      vi.unstubAllGlobals();
    }
  });

  test("a generic Electron browser is not the Clarvy shell", () => {
    expect(getClientEnvironment("Mozilla/5.0 Electron/43.0.0").surface).toBe("web");
  });

  test("parses ClarvyDesktop win32/darwin/linux UA with version and capabilities", () => {
    const winEnv = getClientEnvironment(
      "Mozilla/5.0 (Windows NT 10.0; Win64; x64) Electron/43.0.0 ClarvyDesktop/0.5.0 (win32; x64)",
    );
    expect(winEnv).toEqual({
      surface: "desktop",
      isDesktopApp: true,
      desktopPlatform: "win32",
      desktopArch: "x64",
      desktopVersion: "0.5.0",
      visitorOs: "win32",
      capabilities: {
        hasLandingPage: false,
        showDesktopDownloadPromo: false,
        browserOAuthLogin: true,
        nativeShellSettings: true,
        nativeLocalHost: true,
        canOpenInDesktop: false,
      },
    });

    const macEnv = getClientEnvironment(
      "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) Electron/43.0.0 ClarvyDesktop/0.6.1-rc.1 (darwin; arm64)",
    );
    expect(macEnv.isDesktopApp).toBe(true);
    expect(macEnv.desktopPlatform).toBe("darwin");
    expect(macEnv.desktopArch).toBe("arm64");
    expect(macEnv.desktopVersion).toBe("0.6.1-rc.1");
    expect(macEnv.visitorOs).toBe("darwin");

    const intelMacEnv = getClientEnvironment(
      "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) Electron/43.0.0 ClarvyDesktop/0.5.3 (darwin; x64)",
    );
    expect(intelMacEnv.desktopPlatform).toBe("darwin");
    expect(intelMacEnv.desktopArch).toBe("x64");

    const linuxEnv = getClientEnvironment("Electron/43.0.0 ClarvyDesktop/0.5.0 (linux; x64)");
    expect(linuxEnv.desktopPlatform).toBe("linux");
    expect(linuxEnv.desktopArch).toBe("x64");
    expect(linuxEnv.desktopVersion).toBe("0.5.0");
  });

  test("parses Web desktop & mobile UAs accurately", () => {
    const macBrowser = getClientEnvironment(
      "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 Chrome/136.0.0.0 Safari/537.36",
    );
    expect(macBrowser.surface).toBe("web");
    expect(macBrowser.isDesktopApp).toBe(false);
    expect(macBrowser.desktopPlatform).toBeNull();
    expect(macBrowser.desktopVersion).toBeNull();
    expect(macBrowser.visitorOs).toBe("darwin");
    expect(macBrowser.capabilities).toEqual({
      hasLandingPage: true,
      showDesktopDownloadPromo: true,
      browserOAuthLogin: false,
      nativeShellSettings: false,
      nativeLocalHost: false,
      canOpenInDesktop: true,
    });

    const iosBrowser = getClientEnvironment(
      "Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) AppleWebKit/605.1.15 Mobile/15E148 Safari/604.1",
    );
    expect(iosBrowser.visitorOs).toBe("other");
    expect(iosBrowser.capabilities.canOpenInDesktop).toBe(false);

    const androidBrowser = getClientEnvironment(
      "Mozilla/5.0 (Linux; Android 15; Pixel 9) AppleWebKit/537.36 Chrome/136.0.0.0 Mobile Safari/537.36",
    );
    expect(androidBrowser.visitorOs).toBe("other");
    expect(androidBrowser.capabilities.canOpenInDesktop).toBe(false);
  });

  test("客户端能力按实际版本比较，不将网页、未知版本或候选版当作正式版", () => {
    const win = (version: string) => getClientEnvironment(`ClarvyDesktop/${version} (win32; x64)`);
    expect(desktopVersionAtLeast("0.6.2", win("0.6.2"))).toBe(true);
    expect(desktopVersionAtLeast("0.6.2", win("0.10.0"))).toBe(true);
    expect(desktopVersionAtLeast("0.6.2", win("0.6.2-rc.1"))).toBe(false);
    expect(desktopVersionAtLeast("0.6.2", win("1"))).toBe(false);
    expect(desktopVersionAtLeast("0.6.2", getClientEnvironment("Chrome/136"))).toBe(false);
  });

  test("桌面助手仅在已接入原生入口的 Win/Mac 客户端派发", () => {
    const openSpy = vi.spyOn(window, "open").mockReturnValue(null);
    for (const ua of ["Chrome/136", "ClarvyDesktop/0.5.6 (win32; x64)", "ClarvyDesktop/0.6.1 (linux; x64)"]) {
      Object.defineProperty(navigator, "userAgent", { value: ua, configurable: true });
      expect(desktopPilotShortcut(getClientEnvironment())).toBeNull();
      expect(triggerDesktopShellAction("pilot")).toBe(false);
    }
    expect(openSpy).not.toHaveBeenCalled();
    Object.defineProperty(navigator, "userAgent", { value: "ClarvyDesktop/0.5.7 (darwin; arm64)", configurable: true });
    expect(desktopPilotShortcut(getClientEnvironment())).toBe("⌘+Shift+空格");
    expect(triggerDesktopShellAction("pilot")).toBe(true);
    expect(openSpy).toHaveBeenCalledWith("/__desktop/pilot", "_blank");
  });

  test("triggerDesktopShellAction dispatches zero-preload /__desktop/* window.open only in desktop app", () => {
    const openSpy = vi.spyOn(window, "open").mockReturnValue(null);

    Object.defineProperty(navigator, "userAgent", {
      value: "Mozilla/5.0 (Windows NT 10.0; Win64; x64) Chrome/136.0.0.0",
      configurable: true,
    });
    expect(triggerDesktopShellAction("browser-login")).toBe(false);
    expect(openSpy).not.toHaveBeenCalled();

    Object.defineProperty(navigator, "userAgent", {
      value: "Mozilla/5.0 Electron/43.0.0 ClarvyDesktop/0.5.0 (win32; x64)",
      configurable: true,
    });
    expect(isRunningInDesktopApp()).toBe(true);
    expect(triggerDesktopShellAction("browser-login")).toBe(true);
    expect(openSpy).toHaveBeenLastCalledWith("/__desktop/auth/browser-login", "_blank");

    expect(triggerDesktopShellAction("settings")).toBe(true);
    expect(openSpy).toHaveBeenLastCalledWith("/__desktop/settings", "_blank");

    expect(triggerDesktopShellAction("downloads")).toBe(true);
    expect(openSpy).toHaveBeenLastCalledWith("/__desktop/downloads", "_blank");
    expect(resolveDesktopShellActionPath("downloads")).toBe("/__desktop/downloads");

    expect(triggerDesktopShellAction("local-host")).toBe(true);
    expect(openSpy).toHaveBeenLastCalledWith("/__desktop/local-host", "_blank");

    expect(triggerDesktopShellAction("check-update")).toBe(true);
    expect(openSpy).toHaveBeenLastCalledWith("/__desktop/check-update", "_blank");

    expect(triggerDesktopShellAction({ type: "open-in-browser", path: "/s/abc_1?tab=1" })).toBe(true);
    expect(openSpy).toHaveBeenLastCalledWith(
      "/__desktop/open-in-browser?path=%2Fs%2Fabc_1%3Ftab%3D1",
      "_blank",
    );

    // Unsafe path falls back to root "/"
    expect(resolveDesktopShellActionPath({ type: "open-in-browser", path: "//evil.com/x" })).toBe(
      "/__desktop/open-in-browser?path=%2F",
    );
  });

  test("project folder actions carry the project id (contract 2)", () => {
    expect(resolveDesktopShellActionPath({ type: "bind-project-folder", projectId: "p 1" })).toBe(
      "/__desktop/open-project?projectId=p%201",
    );
    expect(resolveDesktopShellActionPath({ type: "unbind-project-folder", projectId: "p1" })).toBe(
      "/__desktop/open-project?projectId=p1&action=unbind",
    );
    expect(resolveDesktopShellActionPath({ type: "reveal-project-folder", projectId: "p1" })).toBe(
      "/__desktop/open-project?projectId=p1&action=reveal",
    );
    expect(resolveDesktopShellActionPath("open-project")).toBe("/__desktop/open-project");
  });

  test("project-folder-bound detail parsing and error copy", () => {
    expect(parseProjectFolderBoundDetail(null)).toBeNull();
    expect(parseProjectFolderBoundDetail({ ok: true })).toBeNull();
    expect(
      parseProjectFolderBoundDetail({ projectId: "p1", ok: true, action: "bind", folderName: " my-app ", deviceId: "d1" }),
    ).toEqual({ projectId: "p1", ok: true, cancelled: false, action: "bind", folderName: "my-app", deviceId: "d1", error: null });
    expect(projectFolderErrorMessage("login-required")).toContain("登录");
    // 路径校验类错误桌面已弹原生提示，网页不重复。
    expect(projectFolderErrorMessage("home-or-drive-root")).toBeNull();
    expect(projectFolderErrorMessage("workspace-failed")).toBe("没能关联本机文件夹，请稍后重试");
    expect(projectFolderErrorMessage("workspace-failed")).not.toMatch(/[a-z]-[a-z]/);
  });

  test("buildOpenInDesktopUrl builds safe openclaude:// chat/settings/open URLs", () => {
    expect(buildOpenInDesktopUrl({ sessionId: "sess_abc-123" })).toBe(
      "openclaude://chat/sess_abc-123",
    );
    expect(buildOpenInDesktopUrl({ panel: "settings" })).toBe("openclaude://settings");
    expect(buildOpenInDesktopUrl({ path: "/s/123?tab=files" })).toBe(
      "openclaude://open?path=%2Fs%2F123%3Ftab%3Dfiles",
    );
    expect(buildOpenInDesktopUrl({ sessionId: "../evil", path: "//evil.com" })).toBe(
      "openclaude://open?path=%2F",
    );
    expect(buildOpenInDesktopUrl()).toBe("openclaude://open?path=%2F");
  });

  test("resolvePlatformDownloads resolves both Windows x64 and macOS arm64 assets", () => {
    const release: DesktopReleaseLatest = {
      version: "0.5.2",
      configured: true,
      releasePageUrl: "https://github.com/dream-star-end/openclaude/releases/latest",
      publishedAt: "2026-12-14T00:00:00Z",
      notes: "Dual platform release",
      platforms: {
        "win32-x64": {
          url: "https://downloads.congjianai.com/Clarvy-Setup-0.5.2-x64.exe",
          fileName: "Clarvy-Setup-0.5.2-x64.exe",
          sha256: "a".repeat(64),
          size: 92_500_000,
          signed: true,
        },
        "darwin-arm64": {
          url: "https://downloads.congjianai.com/Clarvy-0.5.2-arm64.dmg",
          fileName: "Clarvy-0.5.2-arm64.dmg",
          sha256: "b".repeat(64),
          size: 108_000_000,
          signed: true,
        },
        "darwin-x64": {
          url: "https://downloads.congjianai.com/Clarvy-0.5.2-x64.dmg",
          fileName: "Clarvy-0.5.2-x64.dmg",
          sha256: "c".repeat(64),
          size: 110_000_000,
          signed: true,
        },
      },
    };
    const both = resolvePlatformDownloads(release);
    expect(both?.windows?.href).toBe("https://downloads.congjianai.com/Clarvy-Setup-0.5.2-x64.exe");
    expect(both?.windows?.isDirect).toBe(true);
    expect(both?.macos?.href).toBe("https://downloads.congjianai.com/Clarvy-0.5.2-arm64.dmg");
    expect(both?.macos?.isDirect).toBe(true);
    expect(both?.macos?.sha256).toBe("b".repeat(64));
    expect(both?.macosX64?.href).toBe("https://downloads.congjianai.com/Clarvy-0.5.2-x64.dmg");
    expect(both?.macosX64?.platform).toBe("darwin-x64");
    expect(both?.macosX64?.sha256).toBe("c".repeat(64));

    const intelChoice = resolveVisitorDownloads(release, { visitorOs: "darwin", macArch: "x64" });
    expect(intelChoice.primary?.platform).toBe("darwin-x64");
    expect(intelChoice.secondaryMac?.platform).toBe("darwin-arm64");
    expect(intelChoice.others.map((o) => o.platform)).toEqual(["win32-x64"]);

    const unknownMacChoice = resolveVisitorDownloads(release, { visitorOs: "darwin", macArch: null });
    expect(unknownMacChoice.primary?.platform).toBe("darwin-arm64");
    expect(unknownMacChoice.secondaryMac?.platform).toBe("darwin-x64");

    const winChoice = resolveVisitorDownloads(release, { visitorOs: "win32" });
    expect(winChoice.primary?.platform).toBe("win32-x64");
    expect(winChoice.others.map((o) => o.platform)).toEqual(["darwin-arm64", "darwin-x64"]);

    const linuxChoice = resolveVisitorDownloads(release, { visitorOs: "linux" });
    expect(linuxChoice.primary).toBeNull();
    expect(linuxChoice.secondaryMac).toBeNull();
    expect(linuxChoice.others.map((o) => o.platform)).toEqual(["win32-x64", "darwin-arm64", "darwin-x64"]);

    expect(desktopDeviceErrorByCode("DESKTOP_KILLSWITCH")).toContain("临时维护");
    expect(desktopDeviceErrorByCode("NO_LIVE_DEVICE")).toContain("请重新启用");
    expect(desktopDeviceErrorByCode("DEVICE_LIMIT")).toContain("已达上限");
    expect(desktopDeviceErrorByCode("UNKNOWN_CODE")).toBeNull();

    const legacyWin = resolveWindowsDownload(release);
    expect(legacyWin?.fileName).toBe("Clarvy-Setup-0.5.2-x64.exe");
    expect(isSafeHttpUrl("https://example.com")).toBe(true);
    expect(isSafeHttpUrl("javascript:alert(1)")).toBe(false);
    expect(formatDesktopFileSize(92_500_000)).toBe("88.2 MB");
  });

  test("legacy release pages never become installers; keep actual asset links until the mirror is published", () => {
    const releasePageUrl = "https://github.com/dream-star-end/smart-assistant/releases/latest";
    const fileName = "Clarvy-Setup-0.6.0-x64.exe";
    const asset = { fileName, url: releasePageUrl, size: null, signed: false, sha256: null };
    const release: DesktopReleaseLatest = {
      version: "0.6.0", configured: true, releasePageUrl, publishedAt: null, notes: "",
      platforms: { "win32-x64": asset },
    };
    expect(resolveWindowsDownload(release)?.href).toBeNull();
    expect(resolvePlatformDownloads(release)?.releasePageUrl).toBeNull();
    expect(resolveVisitorDownloads(release, { visitorOs: "win32" }).primary?.href).toBeNull();
    asset.url = `https://github.com/dream-star-end/smart-assistant/releases/download/desktop-v0.6.0/${fileName}`;
    expect(resolveWindowsDownload(release)?.href).toBe(asset.url);
    expect(resolveVisitorDownloads(release, { visitorOs: "darwin" }).primary).toBeNull();
    for (const page of [
      "https://claudeai.chat/desktop-downloads/0.5.0/",
      "https://claudeai.chat.example.org/desktop-downloads/0.6.0/",
    ]) expect(resolvePlatformDownloads({ ...release, releasePageUrl: page })?.releasePageUrl).toBeNull();
  });

  test("detectVisitorMacArch uses Client Hints without misclassifying frozen Intel UA", async () => {
    const frozenMacUa =
      "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 Safari/537.36";
    expect(await detectVisitorMacArch(frozenMacUa)).toBeNull();

    const originalUaData = (navigator as Navigator & { userAgentData?: unknown }).userAgentData;
    try {
      Object.defineProperty(navigator, "userAgentData", {
        value: { getHighEntropyValues: async () => ({ architecture: "x86" }) },
        configurable: true,
      });
      expect(await detectVisitorMacArch(frozenMacUa)).toBe("x64");

      Object.defineProperty(navigator, "userAgentData", {
        value: { getHighEntropyValues: async () => ({ architecture: "arm" }) },
        configurable: true,
      });
      expect(await detectVisitorMacArch(frozenMacUa)).toBe("arm64");
    } finally {
      Object.defineProperty(navigator, "userAgentData", {
        value: originalUaData,
        configurable: true,
      });
    }
  });

  test("resolveDesktopUpdateCapability aligns with updateChecker externalOnly and verified installer rules", () => {
    const release: DesktopReleaseLatest = {
      version: "0.6.0",
      configured: true,
      releasePageUrl: "https://github.com/dream-star-end/smart-assistant/releases/latest",
      publishedAt: null,
      notes: "",
      platforms: {
        "win32-x64": {
          url: "https://github.com/dream-star-end/smart-assistant/releases/download/desktop-v0.6.0/Clarvy-Setup-0.6.0-x64.exe",
          fileName: "Clarvy-Setup-0.6.0-x64.exe",
          sha256: "a".repeat(64),
          size: 90_000_000,
          signed: true,
        },
        "darwin-x64": {
          url: "https://github.com/dream-star-end/smart-assistant/releases/download/desktop-v0.6.0/Clarvy-0.6.0-x64.dmg",
          fileName: "Clarvy-0.6.0-x64.dmg",
          sha256: "b".repeat(64),
          size: 110_000_000,
          signed: true,
        },
      },
    };
    const intelEnv = {
      desktopPlatform: "darwin" as const,
      desktopArch: "x64" as const,
      desktopVersion: "0.5.3",
    };

    const prod = resolveDesktopUpdateCapability({
      env: intelEnv,
      release,
      origin: "https://claudeai.chat",
    });
    expect(prod.hasNewVersion).toBe(true);
    expect(prod.externalOnly).toBe(false);
    expect(prod.canDownloadInApp).toBe(true);

    const dogfood = resolveDesktopUpdateCapability({
      env: intelEnv,
      release,
      origin: "https://v3-dev-sg.claudeai.chat",
    });
    expect(dogfood.hasNewVersion).toBe(true);
    expect(dogfood.externalOnly).toBe(true);
    expect(dogfood.canDownloadInApp).toBe(false);
    expect(dogfood.releasePageUrl).toBe(release.releasePageUrl);

    const missingAsset = resolveDesktopUpdateCapability({
      env: { desktopPlatform: "darwin", desktopArch: "arm64", desktopVersion: "0.5.3" },
      release,
      origin: "https://claudeai.chat",
    });
    expect(missingAsset.hasNewVersion).toBe(true);
    expect(missingAsset.externalOnly).toBe(false);
    expect(missingAsset.canDownloadInApp).toBe(false);
  });

  test("applyClientEnvRootClasses mounts surface and desktop platform classes idempotently", () => {
    const root = document.createElement("html");
    applyClientEnvRootClasses("ClarvyDesktop/0.5.0 (darwin; arm64)", root);
    expect(root.classList.contains("oc-surface-desktop")).toBe(true);
    expect(root.classList.contains("oc-desktop-darwin")).toBe(true);
    expect(root.classList.contains("oc-surface-web")).toBe(false);

    applyClientEnvRootClasses("Mozilla/5.0 (Windows NT 10.0) Chrome/136.0.0.0", root);
    expect(root.classList.contains("oc-surface-web")).toBe(true);
    expect(root.classList.contains("oc-surface-desktop")).toBe(false);
    expect(root.classList.contains("oc-desktop-darwin")).toBe(false);
  });

  test("useClientEnv reports isCompactDesktop only in desktop app within 420-767px", () => {
    Object.defineProperty(navigator, "userAgent", {
      value: "Mozilla/5.0 Electron/43.0.0 ClarvyDesktop/0.5.0 (win32; x64)",
      configurable: true,
    });
    const matchMediaSpy = vi.spyOn(window, "matchMedia").mockImplementation((query: string) => ({
      matches: query.includes("420px"),
      media: query,
      onchange: null,
      addListener: vi.fn(),
      removeListener: vi.fn(),
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
      dispatchEvent: vi.fn(),
    }));

    const { result } = renderHook(() => useClientEnv());
    expect(result.current.surface).toBe("desktop");
    expect(result.current.desktopPlatform).toBe("win32");
    expect(result.current.isCompactDesktop).toBe(true);
    expect(matchMediaSpy).toHaveBeenCalled();
  });

  test("registerServiceWorker skips registration inside desktop app", () => {
    Object.defineProperty(navigator, "userAgent", {
      value: "Mozilla/5.0 Electron/43.0.0 ClarvyDesktop/0.5.0 (win32; x64)",
      configurable: true,
    });
    const addListenerSpy = vi.spyOn(window, "addEventListener");
    registerServiceWorker();
    expect(addListenerSpy).not.toHaveBeenCalledWith("load", expect.any(Function));
  });

  test("isNewerDesktopVersion compares semver with v-prefix and prereleases accurately", () => {
    expect(isNewerDesktopVersion("0.5.0", "0.5.1")).toBe(true);
    expect(isNewerDesktopVersion("v0.5.0", "V0.6.0")).toBe(true);
    expect(isNewerDesktopVersion("0.5.9", "1.0.0")).toBe(true);
    expect(isNewerDesktopVersion("0.5.0", "v0.5.0")).toBe(false);
    expect(isNewerDesktopVersion("0.6.0", "0.5.9")).toBe(false);

    // Prerelease precedence
    expect(isNewerDesktopVersion("0.6.0-rc.1", "0.6.0")).toBe(true);
    expect(isNewerDesktopVersion("0.6.0", "0.6.0-rc.1")).toBe(false);
    expect(isNewerDesktopVersion("0.6.0-rc.2", "0.6.0-rc.10")).toBe(true);
    expect(isNewerDesktopVersion("0.6.0-rc.10", "0.6.0-rc.2")).toBe(false);
    expect(isNewerDesktopVersion("0.6.0-alpha", "0.6.0-beta")).toBe(true);
    expect(isNewerDesktopVersion("0.6.0-alpha", "0.6.0-alpha.1")).toBe(true);
    expect(isNewerDesktopVersion("0.6.0-1", "0.6.0-alpha")).toBe(true);

    // Build metadata does not affect precedence
    expect(isNewerDesktopVersion("0.6.0+build1", "0.6.0+build2")).toBe(false);
    expect(isNewerDesktopVersion("0.6.0+build1", "0.6.1+build1")).toBe(true);

    // Invalid inputs return false
    expect(isNewerDesktopVersion(null, "0.6.0")).toBe(false);
    expect(isNewerDesktopVersion("0.5.0", undefined)).toBe(false);
    expect(isNewerDesktopVersion("", "0.6.0")).toBe(false);
    expect(isNewerDesktopVersion("0.5", "0.6.0")).toBe(false);
    expect(isNewerDesktopVersion("0.5.0", "0.6")).toBe(false);
    expect(isNewerDesktopVersion("0.5.0.1", "0.6.0")).toBe(false);
    expect(isNewerDesktopVersion("0.5.0", "bad-version")).toBe(false);
    expect(isNewerDesktopVersion("0.5.0", "0.6.0-")).toBe(false);
    expect(isNewerDesktopVersion("0.5.0", "0.6.0-rc..1")).toBe(false);
    expect(isNewerDesktopVersion("0.5.0", "0.6.0-01")).toBe(false);
    expect(isNewerDesktopVersion("01.0.0", "1.0.1")).toBe(false);
  });
});
