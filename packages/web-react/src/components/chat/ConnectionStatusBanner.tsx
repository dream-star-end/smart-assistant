import { Cloud, Laptop, Loader2, RotateCw, WifiOff } from "lucide-react";
import { useCallback } from "react";
import { useDesktopExecutionEnv } from "../../hooks/useDesktopExecutionEnv";
import { apiErrorMessage } from "../../lib/api";
import type { ConnBanner } from "../../lib/chat/pure";
import type { AuthSession } from "../../lib/types";
import { cn } from "../../lib/utils";
import { Button, useToast } from "../ui";

/** 识别后端 4503 desktop_offline 投影出的连接状态文案。 */
export function isDesktopOfflineBanner(banner: ConnBanner | null | undefined): boolean {
  return Boolean(banner?.text && banner.text.includes("桌面端未在线"));
}

export interface ConnectionStatusBannerProps {
  banner: NonNullable<ConnBanner>;
  auth?: AuthSession | null;
  canRetryConnect?: boolean;
  onRetryConnect?: () => void;
  /** 本地桌面端离线时，一键切换回云端容器并立刻触发重连。 */
  onSwitchToCloud?: () => void;
  switchingToCloud?: boolean;
  className?: string;
}

/**
 * 会话输入区上方的悬浮连接状态提示：
 * - 无操作态（连接中 / 正在重连 / 网络已断开等）：居中轻盈胶囊，避免短短几字撑出整行空心大框；
 * - 含操作态（已断线 + 立即重连，或本地电脑离线 + 一键切回云端）：圆角悬浮条 + 圆形语义徽章 + 药丸操作按钮，移动端优雅换行。
 */
export function ConnectionStatusBanner({
  banner,
  auth = null,
  canRetryConnect = false,
  onRetryConnect,
  onSwitchToCloud,
  switchingToCloud = false,
  className,
}: ConnectionStatusBannerProps) {
  const { switching: envSwitching, switchExecutionEnv } = useDesktopExecutionEnv(auth);
  const toast = useToast();
  const handleBuiltinSwitchToCloud = useCallback(async () => {
    if (!auth || envSwitching) return;
    try {
      if (!(await switchExecutionEnv("cloud"))) return;
      onRetryConnect?.();
      toast("已切回云端容器，正在重连，稍候即可继续对话", "success");
    } catch (err) {
      toast(apiErrorMessage(err, "切回云端失败，请稍后重试"), "error");
    }
  }, [auth, envSwitching, onRetryConnect, switchExecutionEnv, toast]);

  const effectiveSwitching = Boolean(switchingToCloud || envSwitching);
  const effectiveSwitchToCloud =
    onSwitchToCloud ?? (auth ? () => void handleBuiltinSwitchToCloud() : undefined);
  const isDesktopOffline = isDesktopOfflineBanner(banner);
  const showSwitchToCloud = Boolean(isDesktopOffline && effectiveSwitchToCloud);
  const isWarning = banner.tone === "warning" || showSwitchToCloud;
  const showRetry = Boolean(canRetryConnect && onRetryConnect);
  const role = isWarning ? "alert" : "status";
  const live = isWarning ? "assertive" : "polite";

  if (showSwitchToCloud) {
    return (
      <div
        role={role}
        aria-live={live}
        data-testid="connection-status-banner"
        data-tone="warning"
        data-variant="card"
        data-desktop-offline="true"
        className={cn(
          "oc-status-banner oc-status-banner-warning flex flex-wrap items-center justify-between gap-3 rounded-2xl px-3.5 py-2.5 animate-in",
          className,
        )}
      >
        <div className="flex min-w-0 flex-1 items-center gap-2.5">
          <span
            aria-hidden="true"
            className="oc-icon-badge oc-icon-badge-warning size-7 shrink-0 rounded-full"
          >
            <Laptop size={13.5} strokeWidth={1.95} />
          </span>
          <div className="min-w-0">
            <div className="truncate text-body font-medium leading-snug text-fg tabular-nums">
              {banner.text}
            </div>
            <div className="truncate text-caption text-muted">
              切回云端不会解绑已授权电脑，随时可再切回本地模式
            </div>
          </div>
        </div>
        <div className="flex shrink-0 flex-wrap items-center gap-2">
          {showRetry && (
            <Button
              size="sm"
              shape="pill"
              variant="ghost"
              className="shrink-0 gap-1.5 px-2.5 text-meta font-medium text-muted hover:text-fg"
              disabled={effectiveSwitching}
              onClick={onRetryConnect}
            >
              <RotateCw size={12.5} strokeWidth={2} aria-hidden="true" />
              立即重连
            </Button>
          )}
          <Button
            size="sm"
            shape="pill"
            variant="primary"
            className="shrink-0 gap-1.5 px-3.5 text-meta font-medium"
            loading={effectiveSwitching}
            disabled={effectiveSwitching}
            onClick={effectiveSwitchToCloud}
          >
            <Cloud size={13} strokeWidth={2} aria-hidden="true" />
            {effectiveSwitching ? "正在切回云端…" : "本地电脑已离线 · 切回云端继续对话"}
          </Button>
        </div>
      </div>
    );
  }

  if (!showRetry) {
    return (
      <div className={cn("flex justify-center", className)}>
        <div
          role={role}
          aria-live={live}
          data-testid="connection-status-banner"
          data-tone={banner.tone}
          data-variant="pill"
          className={cn(
            "oc-status-banner inline-flex max-w-full items-center gap-2 rounded-full py-1.5 pl-2 pr-3.5 animate-in",
            isWarning ? "oc-status-banner-warning" : "oc-status-banner-info",
          )}
        >
          <span
            aria-hidden="true"
            className={cn(
              "flex size-5 shrink-0 items-center justify-center rounded-full",
              isWarning ? "bg-warning-soft text-warning" : "bg-info-soft text-info",
            )}
          >
            {isWarning ? (
              <WifiOff size={12} strokeWidth={2.1} />
            ) : (
              <Loader2 size={12} strokeWidth={2.2} className="animate-spin" />
            )}
          </span>
          <span className="min-w-0 truncate text-meta font-medium tracking-[-0.005em] text-fg tabular-nums">
            {banner.text}
          </span>
        </div>
      </div>
    );
  }

  return (
    <div
      role={role}
      aria-live={live}
      data-testid="connection-status-banner"
      data-tone={banner.tone}
      data-variant="card"
      className={cn(
        "oc-status-banner flex items-center justify-between gap-3 rounded-2xl px-3.5 py-2 animate-in",
        isWarning ? "oc-status-banner-warning" : "oc-status-banner-info",
        className,
      )}
    >
      <div className="flex min-w-0 items-center gap-2.5">
        <span
          aria-hidden="true"
          className={cn(
            "oc-icon-badge size-7 rounded-full",
            isWarning ? "oc-icon-badge-warning" : "oc-icon-badge-info",
          )}
        >
          {isWarning ? (
            <WifiOff size={13.5} strokeWidth={1.95} />
          ) : (
            <Loader2 size={13.5} strokeWidth={2} className="animate-spin" />
          )}
        </span>
        <span className="min-w-0 truncate text-body font-medium leading-snug text-fg tabular-nums">
          {banner.text}
        </span>
      </div>
      <Button
        size="sm"
        shape="pill"
        variant="secondary"
        className="shrink-0 gap-1.5 px-3 text-meta font-medium text-warning"
        onClick={onRetryConnect}
      >
        <RotateCw size={12.5} strokeWidth={2} aria-hidden="true" />
        立即重连
      </Button>
    </div>
  );
}
