import "@testing-library/jest-dom/vitest";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, test, vi } from "vitest";
import type { UseAuth } from "../hooks/useAuth";
import type { useTheme } from "../hooks/useTheme";
import { api } from "../lib/api";
import { createMemoryAuthSession } from "../lib/authSession";
import type { PublicConfig, User } from "../lib/types";
import {
  NativeAuthorizePage,
  isAllowedNativeRedirectUri,
  nativeAuthorizeNavigation,
  parseNativeAuthorizeParams,
} from "./NativeAuthorizePage";

const VALID_CHALLENGE = "A".repeat(43);
const VALID_STATE = `nat_${"0123456789abcdef".repeat(2)}`;
const LOOPBACK_REDIRECT = "http://127.0.0.1:45678/auth/callback";
const VALID_SEARCH = `?client_mode=native&code_challenge=${VALID_CHALLENGE}&code_challenge_method=S256&redirect_uri=${encodeURIComponent(LOOPBACK_REDIRECT)}&state=${VALID_STATE}`;

const MOCK_USER: User = {
  id: "user-1",
  displayName: "林从简",
  email: "lin@example.com",
  roles: ["user"],
};

const PUBLIC_CFG: PublicConfig = {
  turnstileSiteKey: "",
  turnstileBypass: true,
  requireEmailVerified: false,
  featureRemoteSsh: false,
  featureImage2: false,
  allowRegistration: true,
};

function createMockAuthState(overrides: Partial<UseAuth> = {}): UseAuth {
  const session = createMemoryAuthSession(() => {}, "tok-browser-session");
  return {
    auth: session,
    authRef: { current: session },
    pendingAccount: null,
    accountSwitchReady: false,
    acceptAccountSwitch: vi.fn(),
    authed: true,
    user: MOCK_USER,
    resolvedIdentity: null,
    setUser: vi.fn(),
    authLoading: false,
    authError: null,
    authRecoveryAvailable: false,
    retryBoot: vi.fn(),
    dismissAuthRecovery: vi.fn(),
    booting: false,
    laneReady: true,
    lane: null,
    clearAuth: vi.fn(),
    login: vi.fn(),
    register: vi.fn(async () => ({ verifyEmailSent: false })),
    verifyEmail: vi.fn(async () => undefined),
    resendVerification: vi.fn(async () => ({ emailSent: true })),
    requestReset: vi.fn(async () => undefined),
    confirmReset: vi.fn(async () => undefined),
    logout: vi.fn(),
    refreshMe: vi.fn(async () => undefined),
    ...overrides,
  };
}

function createMockThemeState(): ReturnType<typeof useTheme> {
  return {
    theme: "light",
    setTheme: vi.fn(),
    cycle: vi.fn(),
    resolved: "light",
  } as unknown as ReturnType<typeof useTheme>;
}

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

describe("parseNativeAuthorizeParams & redirect_uri 校验", () => {
  test("接受标准 loopback 与 openclaude:// 回调，拒绝 localhost/非标准路径/非法参数", () => {
    expect(isAllowedNativeRedirectUri("openclaude://auth/callback")).toBe(true);
    expect(isAllowedNativeRedirectUri("http://127.0.0.1:45678/auth/callback")).toBe(true);
    expect(isAllowedNativeRedirectUri("http://localhost:45678/auth/callback")).toBe(false);
    expect(isAllowedNativeRedirectUri("http://127.0.0.1:80/auth/callback")).toBe(false);
    expect(isAllowedNativeRedirectUri("http://127.0.0.1:45678/other")).toBe(false);
    expect(isAllowedNativeRedirectUri("https://evil.example/auth/callback")).toBe(false);

    const parsed = parseNativeAuthorizeParams(VALID_SEARCH);
    expect(parsed).toEqual({
      codeChallenge: VALID_CHALLENGE,
      codeChallengeMethod: "S256",
      redirectUri: LOOPBACK_REDIRECT,
      state: VALID_STATE,
      isLoopback: true,
    });

    expect(parseNativeAuthorizeParams("?client_mode=web&code_challenge=bad")).toBeNull();
    expect(
      parseNativeAuthorizeParams(
        `?client_mode=native&code_challenge=${VALID_CHALLENGE}&code_challenge_method=plain&redirect_uri=${encodeURIComponent(LOOPBACK_REDIRECT)}&state=${VALID_STATE}`,
      ),
    ).toBeNull();
  });
});

describe("NativeAuthorizePage", () => {
  test("非法 query 参数给出明确错误态且不发请求", () => {
    const authSpy = vi.spyOn(api, "authorizeNative");
    const navSpy = vi.spyOn(nativeAuthorizeNavigation, "assign").mockImplementation(() => {});

    render(
      <NativeAuthorizePage
        authState={createMockAuthState()}
        themeState={createMockThemeState()}
        publicCfg={PUBLIC_CFG}
        publicCfgError={false}
        onRetryPublicConfig={vi.fn()}
        search="?code_challenge=invalid&state=bad"
      />,
    );

    expect(screen.getByTestId("native-authorize-invalid")).toBeInTheDocument();
    expect(screen.getByRole("alert")).toHaveTextContent("授权链接无效");
    expect(authSpy).not.toHaveBeenCalled();

    fireEvent.click(screen.getByRole("button", { name: "返回首页" }));
    expect(navSpy).toHaveBeenCalledWith("/");
  });

  test("未登录态顶部显示提示条并复用 AuthGate 登录", () => {
    const login = vi.fn();
    const authState = createMockAuthState({ auth: null, user: null, authed: false, login });

    render(
      <NativeAuthorizePage
        authState={authState}
        themeState={createMockThemeState()}
        publicCfg={PUBLIC_CFG}
        publicCfgError={false}
        onRetryPublicConfig={vi.fn()}
        search={VALID_SEARCH}
      />,
    );

    expect(screen.getByTestId("native-authorize-login-banner")).toHaveTextContent(
      "请先登录以授权从简桌面端",
    );
    expect(screen.queryByRole("button", { name: "返回首页" })).toBeNull();
    expect(screen.queryByTestId("auth-desktop-download")).toBeNull();

    fireEvent.change(screen.getByLabelText("邮箱"), { target: { value: "lin@example.com" } });
    fireEvent.change(screen.getByLabelText("密码"), { target: { value: "password123" } });
    fireEvent.click(screen.getByRole("button", { name: "登录" }));
    expect(login).toHaveBeenCalledWith("lin@example.com", "password123", "bypass");
  });

  test("已登录态确认授权调用 POST /api/auth/native/authorize、自动跳转 callback_url，不暴露协议黑话与无用复制按钮", async () => {
    const callbackUrl = `${LOOPBACK_REDIRECT}?code=${"c".repeat(43)}&state=${VALID_STATE}&profile_hint=https%3A%2F%2Fclaudeai.chat`;
    const deepLinkUrl = `openclaude://auth/callback?code=${"c".repeat(43)}&state=${VALID_STATE}&profile_hint=https%3A%2F%2Fclaudeai.chat`;
    const authState = createMockAuthState();
    const authorizeSpy = vi.spyOn(api, "authorizeNative").mockResolvedValue({
      callback_url: callbackUrl,
      deep_link_url: deepLinkUrl,
      code: "c".repeat(43),
      state: VALID_STATE,
      profile_hint: "https://claudeai.chat",
      expires_in: 60,
    });
    const navSpy = vi.spyOn(nativeAuthorizeNavigation, "assign").mockImplementation(() => {});

    render(
      <NativeAuthorizePage
        authState={authState}
        themeState={createMockThemeState()}
        publicCfg={PUBLIC_CFG}
        publicCfgError={false}
        onRetryPublicConfig={vi.fn()}
        search={VALID_SEARCH}
      />,
    );

    expect(screen.getByRole("heading", { name: "登录从简桌面版" })).toBeInTheDocument();
    expect(screen.getByTestId("native-authorize-account-name")).toHaveTextContent("林从简");
    expect(screen.getByTestId("native-authorize-account-email")).toHaveTextContent("lin@example.com");
    expect(screen.getByText("确认登录从简桌面版")).toBeInTheDocument();
    expect(document.body.textContent).not.toContain("本地回环安全回调");
    expect(document.body.textContent).not.toContain("一次性 60 秒授权码");

    fireEvent.click(screen.getByTestId("native-authorize-confirm-btn"));

    await waitFor(() =>
      expect(authorizeSpy).toHaveBeenCalledWith(authState.auth, {
        code_challenge: VALID_CHALLENGE,
        code_challenge_method: "S256",
        redirect_uri: LOOPBACK_REDIRECT,
        state: VALID_STATE,
      }),
    );

    expect(navSpy).toHaveBeenCalledWith(callbackUrl);
    expect(await screen.findByTestId("native-authorize-success")).toHaveTextContent(
      "授权完成，正在自动返回从简",
    );
    expect(screen.queryByTestId("native-authorize-copy-btn")).toBeNull();
    expect(document.body.textContent).not.toContain("复制授权链接");
    expect(document.body.textContent).not.toContain("openclaude://");

    // 兜底按钮：打开从简桌面版（使用 deep_link_url）
    fireEvent.click(screen.getByTestId("native-authorize-reopen-btn"));
    expect(navSpy).toHaveBeenLastCalledWith(deepLinkUrl);
  });

  test("点击「切换其他账号」调用 logout", () => {
    const logout = vi.fn();
    render(
      <NativeAuthorizePage
        authState={createMockAuthState({ logout })}
        themeState={createMockThemeState()}
        publicCfg={PUBLIC_CFG}
        publicCfgError={false}
        onRetryPublicConfig={vi.fn()}
        search={VALID_SEARCH}
      />,
    );

    fireEvent.click(screen.getByTestId("native-authorize-switch-account-btn"));
    expect(logout).toHaveBeenCalledTimes(1);
  });
});
