import { Loader2, RotateCw, WifiOff } from "lucide-react";
import type { ConnBanner } from "../../lib/chat/pure";
import { cn } from "../../lib/utils";
import { Button } from "../ui";

/**
 * 识别后端 4503 desktop_offline 投影出的连接状态文案。本机对话的离线提示由
 * ExecutionStatusBar 统一呈现，输入区据此不再叠加这条连接横幅。
 */
export function isDesktopOfflineBanner(banner: ConnBanner | null | undefined): boolean {
  return Boolean(banner?.text && banner.text.includes("桌面端未在线"));
}

export interface ConnectionStatusBannerProps {
  banner: NonNullable<ConnBanner>;
  canRetryConnect?: boolean;
  onRetryConnect?: () => void;
  className?: string;
}

/**
 * 会话输入区上方的悬浮连接状态提示：
 * - 无操作态（连接中 / 正在重连 / 网络已断开等）：居中轻盈胶囊，避免短短几字撑出整行空心大框；
 * - 含操作态（已断线 + 立即重连）：圆角悬浮条 + 圆形语义徽章 + 药丸操作按钮，移动端优雅换行。
 */
export function ConnectionStatusBanner({
  banner,
  canRetryConnect = false,
  onRetryConnect,
  className,
}: ConnectionStatusBannerProps) {
  const isWarning = banner.tone === "warning";
  const showRetry = Boolean(canRetryConnect && onRetryConnect);
  const role = isWarning ? "alert" : "status";
  const live = isWarning ? "assertive" : "polite";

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
          <span className="min-w-0 line-clamp-2 break-words text-meta font-medium tracking-[-0.005em] text-fg tabular-nums">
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
        <span className="min-w-0 line-clamp-2 break-words text-body font-medium leading-snug text-fg tabular-nums">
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
