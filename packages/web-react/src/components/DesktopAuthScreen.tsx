import { ExternalLink, Mail, RefreshCw, Server } from "lucide-react";
import { useEffect, useState } from "react";
import { useClientEnv } from "../hooks/useClientEnv";
import type { Theme } from "../hooks/useTheme";
import { NATIVE_AUTH_FAILED_EVENT, triggerDesktopShellAction } from "../lib/desktopClientEnv";
import { BrandMark } from "./BrandMark";
import { ThemeToggle } from "./ThemeToggle";
import { Alert, Badge, Button, Spinner } from "./ui";

function formatNativeAuthFailure(code: unknown): string {
  const normalized = typeof code === "string" ? code.trim().toLowerCase() : "";
  if (
    normalized === "access_denied" ||
    normalized === "cancelled" ||
    normalized === "canceled" ||
    normalized === "user_cancelled"
  ) {
    return "已取消浏览器授权。你可以重新点击登录，或改用邮箱密码。";
  }
  if (normalized === "web-session-failed") {
    return "浏览器授权已完成，但同步桌面登录状态失败，请重试或改用邮箱密码。";
  }
  if (normalized === "browser-login-failed") {
    return "未能唤起系统浏览器，请重试或改用邮箱密码登录。";
  }
  return "浏览器登录未完成，请重新登录，或改用邮箱密码。";
}

export interface DesktopAuthScreenProps {
  theme: Theme;
  onCycleTheme: () => void;
  onUseEmailPassword: () => void;
  error?: string | null;
  onRetrySession?: () => void;
}

/**
 * Codex Desktop 风格桌面端专属登录屏（零营销、零下载引导、浏览器 PKCE 优先）。
 * 通过零 preload 的 `/__desktop/*` 动作触发宿主原生浏览器授权与服务器设置抽屉。
 */
export function DesktopAuthScreen({
  theme,
  onCycleTheme,
  onUseEmailPassword,
  error,
  onRetrySession,
}: DesktopAuthScreenProps) {
  const env = useClientEnv();
  const [attempt, setAttempt] = useState(0);
  const [triggerError, setTriggerError] = useState<string | null>(null);

  const host =
    typeof location !== "undefined" && location.host ? location.host : "claudeai.chat";
  const isOfficialHost =
    host === "claudeai.chat" ||
    host === "www.claudeai.chat" ||
    host.endsWith(".claudeai.chat");
  const versionLabel = env.desktopVersion ? `v${env.desktopVersion}` : "桌面版";

  useEffect(() => {
    const onNativeAuthFailed = (event: Event) => {
      const detail = (event as CustomEvent<{ code?: unknown } | undefined>).detail;
      setAttempt(0);
      setTriggerError(formatNativeAuthFailure(detail?.code));
    };
    window.addEventListener(NATIVE_AUTH_FAILED_EVENT, onNativeAuthFailed);
    return () => window.removeEventListener(NATIVE_AUTH_FAILED_EVENT, onNativeAuthFailed);
  }, []);

  useEffect(() => {
    if (!attempt) return;
    // Match the native loopback window. Dismissing the screen is not revocation.
    const timer = window.setTimeout(() => {
      setAttempt(0);
      setTriggerError("还没收到浏览器确认。请重新登录，或改用邮箱密码。");
    }, 5 * 60_000);
    return () => window.clearTimeout(timer);
  }, [attempt]);

  function startBrowserLogin() {
    setTriggerError(null);
    const triggered = triggerDesktopShellAction("browser-login");
    if (!triggered) {
      setAttempt(0);
      setTriggerError("未能唤起系统浏览器，请重试或改用邮箱密码登录。");
      return;
    }
    setAttempt(n => n + 1);
  }

  function openServerSettings() {
    setTriggerError(null);
    const triggered = triggerDesktopShellAction("settings");
    if (!triggered) {
      setTriggerError("未能打开服务器设置，请通过顶部菜单切换。");
    }
  }

  return (
    <div
      data-testid="desktop-auth-screen"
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
          <ThemeToggle theme={theme} onCycle={onCycleTheme} />
        </div>
      </header>

      <div className="relative flex flex-1 items-center justify-center px-5 pb-[max(2.5rem,env(safe-area-inset-bottom,0px))] pt-3">
        <div className="relative w-full max-w-[400px]">
          <div className="mb-7 flex flex-col items-center text-center">
            <BrandMark className="mb-4 size-12" fontSize="text-2xl" />
            <h1 className="text-title font-semibold tracking-tight text-fg">登录从简桌面版</h1>
            <p className="mt-1.5 text-body leading-relaxed text-muted">
              登录账号，继续你的对话与本地项目。
            </p>
          </div>

          <div className="oc-surface-card animate-in flex flex-col gap-4 rounded-2xl p-6">
            {error && (
              <Alert tone="danger" density="compact" aria-live="assertive">
                <span>{error}</span>
              </Alert>
            )}

            {error && onRetrySession && (
              <Button
                type="button"
                variant="secondary"
                onClick={onRetrySession}
                className="oc-btn-tactile oc-btn-secondary-craft w-full rounded-xl"
              >
                重试恢复登录状态
              </Button>
            )}

            {triggerError && (
              <Alert tone="warning" density="compact" aria-live="polite">
                <span>{triggerError}</span>
              </Alert>
            )}

            {attempt > 0 ? (
              <div
                data-testid="desktop-browser-login-waiting"
                role="status"
                aria-live="polite"
                className="oc-surface-recessed flex flex-col gap-3 rounded-xl p-4"
              >
                <div className="flex items-center gap-2.5">
                  <Spinner size={16} className="shrink-0 text-accent" />
                  <span className="text-body font-medium text-fg">正在等待浏览器授权…</span>
                </div>
                <p className="text-caption leading-relaxed text-muted">
                  请在系统浏览器中完成账号确认，授权完成后将自动返回从简。
                </p>
                <div className="flex items-center gap-2 pt-0.5">
                  <Button
                    type="button"
                    size="sm"
                    variant="secondary"
                    data-testid="desktop-reopen-browser-btn"
                    onClick={startBrowserLogin}
                    className="oc-btn-tactile oc-btn-secondary-craft flex-1 gap-1.5 rounded-xl"
                  >
                    <RefreshCw size={13.5} strokeWidth={1.85} aria-hidden="true" />
                    重新打开浏览器
                  </Button>
                  <Button
                    type="button"
                    size="sm"
                    variant="ghost"
                    data-testid="desktop-cancel-browser-login-btn"
                    onClick={() => {
                      setAttempt(0);
                      setTriggerError(null);
                    }}
                    className="rounded-xl text-muted hover:text-fg"
                  >
                    返回登录
                  </Button>
                </div>
              </div>
            ) : (
              <div className="flex flex-col gap-2.5">
                <Button
                  type="button"
                  variant="primary"
                  data-testid="desktop-browser-login-btn"
                  onClick={startBrowserLogin}
                  className="oc-btn-primary-craft oc-spring-press oc-icon-nudge h-11 w-full gap-2 rounded-xl text-title"
                >
                  <ExternalLink size={16} strokeWidth={1.85} aria-hidden="true" />
                  在浏览器中登录
                </Button>
                <p className="text-center text-caption text-faint">
                  授权完成后将自动返回从简。
                </p>
              </div>
            )}

            {!isOfficialHost && (
              <div className="border-t border-border/70 pt-3.5">
                <div
                  data-testid="desktop-auth-instance-bar"
                  className="oc-surface-recessed flex items-center justify-between gap-2.5 rounded-xl px-3.5 py-2.5"
                >
                  <div className="flex min-w-0 items-center gap-2">
                    <Server
                      size={14}
                      strokeWidth={1.75}
                      className="shrink-0 text-muted"
                      aria-hidden="true"
                    />
                    <span
                      data-testid="desktop-auth-host"
                      title={host}
                      className="truncate font-mono text-meta text-fg"
                    >
                      {host}
                    </span>
                    <Badge tone="neutral" size="sm" data-testid="desktop-auth-version">
                      {versionLabel}
                    </Badge>
                  </div>
                  <Button
                    type="button"
                    size="sm"
                    variant="ghost"
                    data-testid="desktop-switch-server-btn"
                    onClick={openServerSettings}
                    className="h-7 shrink-0 rounded-lg px-2 text-caption text-muted hover:text-fg"
                  >
                    切换服务器
                  </Button>
                </div>
              </div>
            )}
          </div>

          <div className="mt-4 flex flex-col items-center gap-2">
            <button
              type="button"
              data-testid="desktop-use-email-login-btn"
              onClick={() => {
                setAttempt(0);
                onUseEmailPassword();
              }}
              className="oc-spring-press inline-flex items-center gap-1.5 rounded-full px-3.5 py-1.5 text-body font-medium text-muted transition-colors hover:bg-hover hover:text-fg focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
            >
              <Mail size={14} strokeWidth={1.8} aria-hidden="true" />
              改用邮箱密码登录
            </button>
            {isOfficialHost && (
              <div
                data-testid="desktop-auth-instance-bar"
                className="flex flex-wrap items-center justify-center gap-x-2 gap-y-1 text-caption text-faint"
              >
                <span data-testid="desktop-auth-host" title={host} className="font-mono">
                  {host}
                </span>
                <span aria-hidden="true">·</span>
                <span data-testid="desktop-auth-version" className="font-mono">
                  {versionLabel}
                </span>
                <span aria-hidden="true">·</span>
                <button
                  type="button"
                  data-testid="desktop-switch-server-btn"
                  onClick={openServerSettings}
                  className="text-caption text-faint underline-offset-4 transition-colors hover:text-muted hover:underline focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
                >
                  切换服务器
                </button>
              </div>
            )}
          </div>
        </div>
      </div>
    </div>
  );
}
