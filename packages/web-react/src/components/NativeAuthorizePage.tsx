import {
  Check,
  CheckCircle2,
  Copy,
  ExternalLink,
  LogOut,
  Monitor,
  Server,
  ShieldCheck,
  UserCheck,
} from "lucide-react";
import { useMemo, useState } from "react";
import type { UseAuth } from "../hooks/useAuth";
import type { useTheme } from "../hooks/useTheme";
import { api, apiErrorMessage } from "../lib/api";
import type { PublicConfig } from "../lib/types";
import { AuthGate } from "./AuthGate";
import { BrandMark } from "./BrandMark";
import { ThemeToggle } from "./ThemeToggle";
import { Alert, Badge, Button } from "./ui";

const NATIVE_REDIRECT_URI = "openclaude://auth/callback";
const CODE_CHALLENGE_S256_RE = /^[A-Za-z0-9_-]{43}$/;
const NATIVE_STATE_RE = /^nat_[0-9a-f]{32}$/;
const LOOPBACK_PORT_RE = /^\d+$/;

export interface NativeAuthorizeParams {
  codeChallenge: string;
  codeChallengeMethod: "S256";
  redirectUri: string;
  state: string;
  isLoopback: boolean;
}

/** 可测导航缝：生产走 window.location.assign，单测 spy 本对象。 */
export const nativeAuthorizeNavigation = {
  assign(url: string): void {
    window.location.assign(url);
  },
};

export function isAllowedNativeRedirectUri(uri: unknown): uri is string {
  if (typeof uri !== "string") return false;
  if (uri === NATIVE_REDIRECT_URI) return true;
  try {
    const parsed = new URL(uri);
    if (parsed.protocol !== "http:") return false;
    if (parsed.hostname !== "127.0.0.1") return false;
    if (parsed.username !== "" || parsed.password !== "") return false;
    if (parsed.pathname !== "/auth/callback") return false;
    if (parsed.search !== "" || parsed.hash !== "") return false;
    if (!LOOPBACK_PORT_RE.test(parsed.port)) return false;
    const port = Number(parsed.port);
    if (!Number.isInteger(port) || port < 1024 || port > 65535) return false;
    return uri === `http://127.0.0.1:${port}/auth/callback`;
  } catch {
    return false;
  }
}

export function isSafeNativeCallbackUrl(url: unknown): url is string {
  if (typeof url !== "string" || !url.trim()) return false;
  if (url.startsWith(`${NATIVE_REDIRECT_URI}?`)) return true;
  try {
    const parsed = new URL(url);
    if (parsed.protocol !== "http:") return false;
    if (parsed.hostname !== "127.0.0.1") return false;
    if (parsed.username !== "" || parsed.password !== "") return false;
    if (parsed.pathname !== "/auth/callback") return false;
    if (!LOOPBACK_PORT_RE.test(parsed.port)) return false;
    const port = Number(parsed.port);
    if (!Number.isInteger(port) || port < 1024 || port > 65535) return false;
    return parsed.search.length > 1;
  } catch {
    return false;
  }
}

export function parseNativeAuthorizeParams(
  search = typeof location !== "undefined" ? location.search : "",
): NativeAuthorizeParams | null {
  const q = new URLSearchParams(search);
  const one = (key: string): string | null => {
    const all = q.getAll(key);
    return all.length === 1 ? (all[0] ?? null) : null;
  };

  const clientModeAll = q.getAll("client_mode");
  if (clientModeAll.length > 0 && (clientModeAll.length !== 1 || clientModeAll[0] !== "native")) {
    return null;
  }

  const codeChallenge = one("code_challenge");
  const codeChallengeMethod = one("code_challenge_method");
  const redirectUri = one("redirect_uri");
  const state = one("state");

  if (!codeChallenge || !CODE_CHALLENGE_S256_RE.test(codeChallenge)) return null;
  if (codeChallengeMethod !== "S256") return null;
  if (!isAllowedNativeRedirectUri(redirectUri)) return null;
  if (!state || !NATIVE_STATE_RE.test(state)) return null;

  return {
    codeChallenge,
    codeChallengeMethod: "S256",
    redirectUri,
    state,
    isLoopback: redirectUri.startsWith("http://127.0.0.1:"),
  };
}

export interface NativeAuthorizePageProps {
  authState: UseAuth;
  themeState: ReturnType<typeof useTheme>;
  publicCfg: PublicConfig | null;
  publicCfgError: boolean;
  onRetryPublicConfig: () => void;
  onRegistered?: () => void;
  search?: string;
}

interface AuthorizedResult {
  callbackUrl: string;
  deepLinkUrl: string;
}

/**
 * 系统浏览器授权确认页（`/auth/native/authorize`）：
 * 承接桌面端 PKCE 授权请求；未登录时在页内复用 AuthGate 完成登录，
 * 已登录时展示账号/实例/权限确认卡，调用 POST /api/auth/native/authorize 并回跳桌面端。
 */
export function NativeAuthorizePage({
  authState,
  themeState,
  publicCfg,
  publicCfgError,
  onRetryPublicConfig,
  onRegistered,
  search,
}: NativeAuthorizePageProps) {
  const authorizeParams = useMemo(() => parseNativeAuthorizeParams(search), [search]);
  const [submitting, setSubmitting] = useState(false);
  const [submitError, setSubmitError] = useState<string | null>(null);
  const [authorized, setAuthorized] = useState<AuthorizedResult | null>(null);
  const [copiedLink, setCopiedLink] = useState(false);
  const [copyError, setCopyError] = useState<string | null>(null);

  const host =
    typeof location !== "undefined" && location.host ? location.host : "claudeai.chat";
  const { theme, cycle } = themeState;
  const {
    auth,
    user,
    authLoading,
    authError,
    authRecoveryAvailable,
    retryBoot,
    login,
    register,
    verifyEmail,
    resendVerification,
    requestReset,
    confirmReset,
    logout,
  } = authState;

  if (!authorizeParams) {
    return (
      <div
        data-testid="native-authorize-invalid"
        className="relative flex h-full flex-col overflow-y-auto bg-bg"
      >
        <header className="relative z-10 w-full shrink-0 pt-[env(safe-area-inset-top,0px)]">
          <div className="flex items-center justify-end px-4 py-3">
            <ThemeToggle theme={theme} onCycle={cycle} />
          </div>
        </header>
        <div className="relative flex flex-1 items-center justify-center px-5 pb-[max(2.5rem,env(safe-area-inset-bottom,0px))] pt-3">
          <div className="w-full max-w-[420px]">
            <div className="mb-7 flex flex-col items-center text-center">
              <BrandMark className="mb-4 size-12" fontSize="text-2xl" />
              <h1 className="text-xl font-semibold tracking-tight text-fg">无法完成桌面端授权</h1>
              <p className="mt-1.5 text-body text-muted">请求参数缺失或不符合安全校验规则</p>
            </div>
            <div className="oc-surface-card flex flex-col gap-4 rounded-2xl p-6">
              <Alert tone="danger" role="alert">
                授权链接无效或已损坏，请回到从简桌面端重新点击「在浏览器中登录」发起授权。
              </Alert>
              <Button
                type="button"
                variant="secondary"
                className="oc-btn-tactile oc-btn-secondary-craft w-full rounded-xl"
                onClick={() => nativeAuthorizeNavigation.assign("/")}
              >
                返回首页
              </Button>
            </div>
          </div>
        </div>
      </div>
    );
  }

  if (!auth || !user) {
    return (
      <div className="h-full animate-in" data-testid="native-authorize-login-stage">
        <AuthGate
          onLogin={login}
          onRegister={async (input) => {
            const res = await register(input);
            onRegistered?.();
            return res;
          }}
          onVerifyEmail={async (email, code) => {
            onRegistered?.();
            await verifyEmail(email, code);
          }}
          onResendVerification={resendVerification}
          onRequestReset={requestReset}
          onConfirmReset={confirmReset}
          loading={authLoading}
          error={authError}
          onRetrySession={authRecoveryAvailable ? retryBoot : undefined}
          theme={theme}
          onCycleTheme={cycle}
          turnstileBypass={publicCfg?.turnstileBypass}
          turnstileSiteKey={publicCfg?.turnstileSiteKey}
          publicCfgError={publicCfgError}
          onRetryPublicConfig={onRetryPublicConfig}
          allowRegistration={publicCfg?.allowRegistration ?? true}
          requireEmailVerified={publicCfg?.requireEmailVerified ?? false}
          initialMode="login"
          hideFooterPromo
          disableDesktopScreen
          topBanner={
            <div
              data-testid="native-authorize-login-banner"
              className="oc-surface-card mb-5 flex items-start gap-3 rounded-2xl px-4 py-3.5"
            >
              <span
                className="oc-icon-badge oc-icon-badge-accent mt-0.5 size-8 shrink-0 rounded-lg"
                aria-hidden="true"
              >
                <Monitor size={15} strokeWidth={1.85} />
              </span>
              <div className="min-w-0">
                <p className="text-body font-semibold text-fg">请先登录以授权从简桌面端</p>
                <p className="mt-0.5 text-caption leading-relaxed text-muted">
                  登录成功后将自动留在当前页完成授权确认（目标实例{" "}
                  <span className="font-mono text-fg">{host}</span>）。
                </p>
              </div>
            </div>
          }
        />
      </div>
    );
  }

  async function handleConfirmAuthorize() {
    if (!auth || !authorizeParams || submitting) return;
    const epoch = auth.snapshot().epoch;
    setSubmitting(true);
    setSubmitError(null);
    setCopyError(null);
    try {
      const res = await api.authorizeNative(auth, {
        code_challenge: authorizeParams.codeChallenge,
        code_challenge_method: "S256",
        redirect_uri: authorizeParams.redirectUri,
        state: authorizeParams.state,
      });
      if (auth.snapshot().epoch !== epoch) return;
      const safeCallback = isSafeNativeCallbackUrl(res.callback_url) ? res.callback_url : null;
      const safeDeepLink = isSafeNativeCallbackUrl(res.deep_link_url) ? res.deep_link_url : null;
      const targetCallback = safeCallback ?? safeDeepLink;
      if (!targetCallback) {
        setSubmitError("服务端返回了无效的授权回调地址，请在桌面端重新发起。");
        return;
      }
      const nextResult: AuthorizedResult = {
        callbackUrl: targetCallback,
        deepLinkUrl: safeDeepLink ?? targetCallback,
      };
      setAuthorized(nextResult);
      nativeAuthorizeNavigation.assign(nextResult.callbackUrl);
    } catch (err) {
      if (auth.snapshot().epoch !== epoch) return;
      setSubmitError(apiErrorMessage(err, "桌面端授权失败，请重试或在桌面端重新发起登录"));
    } finally {
      if (auth.snapshot().epoch === epoch) {
        setSubmitting(false);
      }
    }
  }

  async function handleCopyAuthorizeLink() {
    if (!authorized) return;
    setCopyError(null);
    const linkToCopy = authorized.deepLinkUrl || authorized.callbackUrl;
    try {
      await navigator.clipboard.writeText(linkToCopy);
      setCopiedLink(true);
      window.setTimeout(() => setCopiedLink(false), 1800);
    } catch {
      setCopiedLink(false);
      setCopyError("复制失败，请点击上方「再次打开桌面端」重试唤起。");
    }
  }

  function handleSwitchAccount() {
    setAuthorized(null);
    setSubmitError(null);
    setCopyError(null);
    logout();
  }

  return (
    <div
      data-testid="native-authorize-page"
      className="relative flex h-full flex-col overflow-y-auto bg-bg"
    >
      <div
        aria-hidden="true"
        className="pointer-events-none fixed inset-0 opacity-70"
        style={{
          background:
            "radial-gradient(58% 48% at 50% -10%, color-mix(in srgb, var(--accent) 14%, transparent), transparent 72%)",
        }}
      />

      <header className="relative z-10 w-full shrink-0 pt-[env(safe-area-inset-top,0px)]">
        <div className="flex items-center justify-end px-4 py-3">
          <ThemeToggle theme={theme} onCycle={cycle} />
        </div>
      </header>

      <div className="relative flex flex-1 items-center justify-center px-5 pb-[max(2.5rem,env(safe-area-inset-bottom,0px))] pt-3">
        <div className="relative w-full max-w-[440px]">
          <div className="mb-7 flex flex-col items-center text-center">
            <BrandMark className="mb-4 size-12" fontSize="text-2xl" />
            <h1 className="text-xl font-semibold tracking-tight text-fg">授权从简桌面端</h1>
            <p className="mt-1.5 text-body leading-relaxed text-muted">
              确认身份后将安全返回桌面客户端，不会影响当前浏览器登录状态
            </p>
          </div>

          <div
            data-testid="native-authorize-card"
            className="oc-surface-card animate-in flex flex-col gap-4 rounded-2xl p-6"
          >
            {authorized ? (
              <div data-testid="native-authorize-success" className="flex flex-col gap-3.5">
                <div className="oc-callout oc-callout-success flex items-center gap-3 rounded-xl p-3.5">
                  <span
                    className="oc-icon-badge oc-icon-badge-success size-8 shrink-0 rounded-lg"
                    aria-hidden="true"
                  >
                    <CheckCircle2 size={16} strokeWidth={1.85} />
                  </span>
                  <div className="min-w-0">
                    <p role="status" className="text-body font-semibold text-fg">
                      授权已完成，正在返回从简桌面端
                    </p>
                    <p className="mt-0.5 text-caption text-muted">
                      桌面端完成登录接力后，你可以安全关闭此浏览器标签页。
                    </p>
                  </div>
                </div>

                <Button
                  type="button"
                  variant="primary"
                  data-testid="native-authorize-reopen-btn"
                  onClick={() => nativeAuthorizeNavigation.assign(authorized.deepLinkUrl)}
                  className="oc-btn-primary-craft oc-spring-press h-11 w-full gap-2 rounded-xl text-title"
                >
                  <ExternalLink size={15} strokeWidth={1.85} aria-hidden="true" />
                  再次打开桌面端
                </Button>

                <Button
                  type="button"
                  variant="secondary"
                  data-testid="native-authorize-copy-btn"
                  onClick={() => void handleCopyAuthorizeLink()}
                  className="oc-btn-tactile oc-btn-secondary-craft w-full gap-1.5 rounded-xl"
                >
                  {copiedLink ? (
                    <>
                      <Check size={14} strokeWidth={2} aria-hidden="true" />
                      已复制授权链接
                    </>
                  ) : (
                    <>
                      <Copy size={14} strokeWidth={1.8} aria-hidden="true" />
                      复制授权链接
                    </>
                  )}
                </Button>

                {copyError && (
                  <Alert tone="warning" density="compact">
                    {copyError}
                  </Alert>
                )}

                <div className="oc-surface-recessed rounded-xl px-3.5 py-3 text-caption leading-relaxed text-muted">
                  如果浏览器拦截了桌面协议唤起，请点击上方「再次打开桌面端」，或在允许打开{" "}
                  <span className="font-mono text-fg">openclaude://</span> 链接后重试。
                </div>
              </div>
            ) : (
              <>
                <div className="oc-surface-recessed flex flex-col gap-3 rounded-xl p-4">
                  <div className="flex items-center gap-3">
                    <span
                      className="oc-icon-badge oc-icon-badge-accent size-9 shrink-0 rounded-xl"
                      aria-hidden="true"
                    >
                      <UserCheck size={17} strokeWidth={1.8} />
                    </span>
                    <div className="min-w-0 flex-1">
                      <p
                        data-testid="native-authorize-account-name"
                        className="truncate text-section font-semibold text-fg"
                      >
                        {user.displayName || "当前账号"}
                      </p>
                      {user.email && (
                        <p
                          data-testid="native-authorize-account-email"
                          className="truncate font-mono text-caption text-muted"
                        >
                          {user.email}
                        </p>
                      )}
                    </div>
                  </div>

                  <div className="flex flex-wrap items-center justify-between gap-2 border-t border-border/70 pt-3 text-caption">
                    <span className="inline-flex items-center gap-1.5 text-muted">
                      <Server size={13} strokeWidth={1.75} aria-hidden="true" />
                      目标实例
                    </span>
                    <span
                      data-testid="native-authorize-host"
                      className="truncate font-mono text-meta font-medium text-fg"
                    >
                      {host}
                    </span>
                  </div>

                  <div className="flex flex-wrap items-center justify-between gap-2 text-caption">
                    <span className="text-muted">回调通道</span>
                    <Badge tone="neutral" size="sm">
                      {authorizeParams.isLoopback ? "本地回环安全回调" : "桌面协议回跳"}
                    </Badge>
                  </div>
                </div>

                <div className="oc-surface-recessed flex items-start gap-2.5 rounded-xl px-3.5 py-3">
                  <ShieldCheck
                    size={16}
                    strokeWidth={1.85}
                    className="mt-0.5 shrink-0 text-accent"
                    aria-hidden="true"
                  />
                  <div className="min-w-0 text-caption leading-relaxed text-muted">
                    <p className="font-medium text-fg">授予从简桌面端访问当前账号的独立会话</p>
                    <p className="mt-0.5">
                      仅签发一次性 60 秒授权码用于桌面端建立独立会话；你随时可在桌面端退出登录。
                    </p>
                  </div>
                </div>

                {submitError && (
                  <Alert tone="danger" density="compact" aria-live="assertive">
                    {submitError}
                  </Alert>
                )}

                <div className="flex flex-col gap-2 pt-1">
                  <Button
                    type="button"
                    variant="primary"
                    data-testid="native-authorize-confirm-btn"
                    loading={submitting}
                    disabled={submitting}
                    onClick={() => void handleConfirmAuthorize()}
                    className="oc-btn-primary-craft oc-spring-press h-11 w-full gap-2 rounded-xl text-title"
                  >
                    确认授权并打开桌面端
                  </Button>
                  <Button
                    type="button"
                    variant="secondary"
                    data-testid="native-authorize-switch-account-btn"
                    disabled={submitting}
                    onClick={handleSwitchAccount}
                    className="oc-btn-tactile oc-btn-secondary-craft w-full gap-1.5 rounded-xl"
                  >
                    <LogOut size={14} strokeWidth={1.8} aria-hidden="true" />
                    切换其他账号
                  </Button>
                </div>
              </>
            )}
          </div>
        </div>
      </div>
    </div>
  );
}
