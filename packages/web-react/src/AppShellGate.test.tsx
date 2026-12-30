import "@testing-library/jest-dom/vitest";
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeAll, describe, expect, test, vi } from "vitest";
import { AppShellGate, PUBLIC_CONFIG_RETRY_DELAYS_MS } from "./AppShellGate";
import { registerComposerDropTarget } from "./components/composer/composerDropBus";
import { ApiError, api } from "./lib/api";
import { clearAuthHint, setAuthHint } from "./lib/authHint";

const originalUserAgent = navigator.userAgent;

beforeAll(async () => {
  await Promise.all([
    import("./components/AuthGate"),
    import("./components/NativeAuthorizePage"),
  ]);
});

afterEach(() => {
  cleanup();
  clearAuthHint();
  vi.restoreAllMocks();
  vi.useRealTimers();
  window.history.replaceState({}, "", "/");
  Object.defineProperty(navigator, "userAgent", {
    value: originalUserAgent,
    configurable: true,
  });
});

test("聊天附件深链在未登录时直接打开登录页，保留会话和附件定位", async () => {
  const path = "/s/im" + "9".repeat(28);
  const query = "?delivery=" + "1".repeat(32);
  window.history.replaceState({}, "", path + query);
  vi.spyOn(api, "refresh").mockImplementation(async (session, epoch) => ({
    kind: "invalid",
    epoch: epoch ?? session.snapshot().epoch,
  }));
  vi.spyOn(api, "getPublicConfig").mockResolvedValue({
    turnstileBypass: true,
    allowRegistration: true,
    requireEmailVerified: false,
  } as never);
  render(<AppShellGate />);
  expect(await screen.findByLabelText("邮箱")).toBeVisible();
  expect(location.pathname + location.search).toBe(path + query);
});

describe("AppShellGate — getPublicConfig 指数退避与错误兜底(UX-1)", () => {
  test("连续失败按 1s -> 2s -> 3s 最多重试 3 次后向 AuthGate 传递 publicCfgError，点击重新加载可恢复", async () => {
    vi.useFakeTimers();
    window.history.replaceState({}, "", "/?siteInvite=inv_test_1");
    vi.spyOn(api, "refresh").mockRejectedValue(
      new ApiError({ status: 401, code: "INVALID_REFRESH", message: "no refresh cookie" }),
    );
    const getCfg = vi
      .spyOn(api, "getPublicConfig")
      .mockRejectedValue(new Error("gateway 502"));

    render(<AppShellGate />);

    // Flush lazy boundary + initial boot refresh + initial getPublicConfig attempt (#1)
    await act(async () => {
      await vi.advanceTimersByTimeAsync(50);
    });
    expect(PUBLIC_CONFIG_RETRY_DELAYS_MS).toEqual([1000, 2000, 3000]);
    expect(getCfg).toHaveBeenCalledTimes(1);

    // Retry #1 after 1000ms
    await act(async () => {
      await vi.advanceTimersByTimeAsync(1000);
    });
    expect(getCfg).toHaveBeenCalledTimes(2);

    // Retry #2 after 2000ms
    await act(async () => {
      await vi.advanceTimersByTimeAsync(2000);
    });
    expect(getCfg).toHaveBeenCalledTimes(3);

    // Retry #3 after 3000ms -> exhausts max 3 retries and surfaces error alert in AuthGate
    await act(async () => {
      await vi.advanceTimersByTimeAsync(3000);
    });
    expect(getCfg).toHaveBeenCalledTimes(4);
    expect(screen.getByText("安全配置加载失败，请检查网络后重试")).toBeInTheDocument();

    // No infinite 5th retry even after another 10s
    await act(async () => {
      await vi.advanceTimersByTimeAsync(10_000);
    });
    expect(getCfg).toHaveBeenCalledTimes(4);

    // Clicking 「重新加载」 triggers a fresh request and recovers when network is back
    getCfg.mockResolvedValueOnce({
      turnstileBypass: true,
      allowRegistration: true,
      requireEmailVerified: false,
    } as never);
    vi.useRealTimers();
    fireEvent.click(screen.getByRole("button", { name: "重新加载" }));
    await waitFor(() =>
      expect(screen.queryByText("安全配置加载失败，请检查网络后重试")).toBeNull(),
    );
    expect(getCfg).toHaveBeenCalledTimes(5);
  });
});

describe("AppShellGate — 桌面端彻底去营销首页与系统浏览器授权路由", () => {
  test("桌面端根路径未登录直接渲染 Codex 风格桌面登录屏，绝不渲染 Landing", async () => {
    Object.defineProperty(navigator, "userAgent", {
      value: "Mozilla/5.0 Electron/43.0.0 ClarvyDesktop/0.5.0 (win32; x64)",
      configurable: true,
    });
    window.history.replaceState({}, "", "/");
    vi.spyOn(api, "refresh").mockRejectedValue(
      new ApiError({ status: 401, code: "INVALID_REFRESH", message: "no refresh cookie" }),
    );
    vi.spyOn(api, "getPublicConfig").mockResolvedValue({
      turnstileBypass: true,
      allowRegistration: true,
      requireEmailVerified: false,
    } as never);

    render(<AppShellGate />);

    expect(await screen.findByTestId("desktop-auth-screen")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "在浏览器中登录" })).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "返回首页" })).toBeNull();
  });

  test("桌面端会话失效/登出（onClearAuth）留在桌面登录屏，永不跳回 Landing", async () => {
    Object.defineProperty(navigator, "userAgent", {
      value: "Mozilla/5.0 Electron/43.0.0 ClarvyDesktop/0.5.0 (darwin; arm64)",
      configurable: true,
    });
    setAuthHint();
    window.history.replaceState({}, "", "/");
    vi.spyOn(api, "refresh").mockImplementation(async (session, epoch) => ({
      kind: "invalid",
      epoch: epoch ?? session.snapshot().epoch,
    }));
    vi.spyOn(api, "getPublicConfig").mockResolvedValue({
      turnstileBypass: true,
      allowRegistration: true,
      requireEmailVerified: false,
    } as never);

    render(<AppShellGate />);

    expect(await screen.findByTestId("desktop-auth-screen")).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "返回首页" })).toBeNull();
    expect(screen.queryByTestId("landing-hero-desktop-download")).toBeNull();
  });

  test("系统浏览器访问 /auth/native/authorize 渲染 NativeAuthorizePage（未登录内嵌登录提示条，已登录进授权确认卡）", async () => {
    const challenge = "B".repeat(43);
    const state = `nat_${"abcdef0123456789".repeat(2)}`;
    const redirectUri = encodeURIComponent("http://127.0.0.1:41234/auth/callback");
    window.history.replaceState(
      {},
      "",
      `/auth/native/authorize?client_mode=native&code_challenge=${challenge}&code_challenge_method=S256&redirect_uri=${redirectUri}&state=${state}`,
    );
    vi.spyOn(api, "refresh").mockImplementation(async (session, epoch) => ({
      kind: "invalid",
      epoch: epoch ?? session.snapshot().epoch,
    }));
    vi.spyOn(api, "getPublicConfig").mockResolvedValue({
      turnstileBypass: true,
      allowRegistration: true,
      requireEmailVerified: false,
    } as never);

    const { unmount } = render(<AppShellGate />);
    expect(await screen.findByTestId("native-authorize-login-banner")).toHaveTextContent(
      "请先登录以授权从简桌面端",
    );
    unmount();

    // 已登录态（通过浏览器常规 oc_auth_hint 静默恢复）直接进授权确认卡，点击「切换其他账号」留在授权页登录态
    setAuthHint();
    vi.spyOn(api, "refresh").mockImplementation(async (session, epoch) => {
      const resolvedEpoch = epoch ?? session.snapshot().epoch;
      session.commitToken(resolvedEpoch, "tok-browser-1");
      return {
        kind: "success",
        epoch: resolvedEpoch,
        result: {
          accessToken: "tok-browser-1",
          accessExp: Math.floor(Date.now() / 1000) + 900,
          remember: true,
        },
      };
    });
    vi.spyOn(api, "getMe").mockResolvedValue({
      id: "u-native-1",
      displayName: "测试账号",
      email: "test@example.com",
      roles: ["user"],
      lane: null,
    });
    vi.spyOn(api, "logout").mockResolvedValue(undefined);
    window.history.replaceState(
      {},
      "",
      `/auth/native/authorize?client_mode=native&code_challenge=${challenge}&code_challenge_method=S256&redirect_uri=${redirectUri}&state=${state}`,
    );

    render(<AppShellGate />);
    expect(await screen.findByTestId("native-authorize-card")).toBeInTheDocument();
    expect(screen.getByTestId("native-authorize-account-name")).toHaveTextContent("测试账号");
    expect(screen.getByTestId("native-authorize-confirm-btn")).toHaveTextContent(
      "确认授权并打开桌面端",
    );

    fireEvent.click(screen.getByTestId("native-authorize-switch-account-btn"));
    expect(await screen.findByTestId("native-authorize-login-banner")).toHaveTextContent(
      "请先登录以授权从简桌面端",
    );
  });
});

describe("AppShellGate — 延迟加载 GlobalFileDropOverlay", () => {
  test("首次文件拖入即拦截浏览器默认跳转并按需挂载浮层", async () => {
    vi.spyOn(api, "refresh").mockImplementation(async (session, epoch) => ({
      kind: "invalid",
      epoch: epoch ?? session.snapshot().epoch,
    }));
    const unregister = registerComposerDropTarget();
    try {
      render(<AppShellGate />);
      const makeFileDrag = (type: string) => {
        const evt = new Event(type, { bubbles: true, cancelable: true });
        Object.defineProperty(evt, "dataTransfer", {
          value: { types: ["Files"], items: [], files: [], dropEffect: "none" },
          configurable: true,
        });
        return evt;
      };

      const enter = makeFileDrag("dragenter");
      await act(async () => {
        window.dispatchEvent(enter);
      });
      expect(enter.defaultPrevented).toBe(true);

      await waitFor(async () => {
        const over = makeFileDrag("dragover");
        await act(async () => {
          window.dispatchEvent(over);
        });
        expect(over.defaultPrevented).toBe(true);
        expect(screen.getByTestId("global-file-drop-overlay")).toBeInTheDocument();
      });
    } finally {
      unregister();
    }
  });
});
