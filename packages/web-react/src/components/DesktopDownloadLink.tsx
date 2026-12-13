import { Download, Monitor } from "lucide-react";
import { useDesktopRelease } from "../hooks/useDesktopRelease";
import { isRunningInDesktopApp, resolveWindowsDownload } from "../lib/desktopClientEnv";
import { cn } from "../lib/utils";
import { buttonVariants } from "./ui";

export interface DesktopDownloadLinkProps {
  variant: "landing-hero" | "landing-footer" | "auth-gate";
  className?: string;
}

/**
 * 克制的 Windows 桌面版轻入口，共享 useDesktopRelease 缓存；
 * 若当前已在桌面端运行或服务端未提供有效下载链接，则静默不渲染，绝不出现死链。
 */
export function DesktopDownloadLink({ variant, className }: DesktopDownloadLinkProps) {
  const runningInDesktop = isRunningInDesktopApp();
  const { release } = useDesktopRelease({ enabled: !runningInDesktop });
  if (runningInDesktop) return null;

  const download = resolveWindowsDownload(release);
  if (!download?.href) return null;

  const linkProps = download.isDirect
    ? { href: download.href, download: download.fileName }
    : { href: download.href, target: "_blank" as const, rel: "noopener noreferrer" };

  if (variant === "landing-footer") {
    return (
      <a
        {...linkProps}
        data-testid="landing-footer-desktop-download"
        className={cn(className)}
      >
        Windows 桌面版
      </a>
    );
  }

  if (variant === "auth-gate") {
    return (
      <div className={cn("flex justify-center", className)}>
        <a
          {...linkProps}
          data-testid="auth-desktop-download"
          className="inline-flex items-center gap-1.5 rounded-full px-3 py-1 text-caption text-muted transition-colors hover:bg-hover hover:text-fg focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring [@media(hover:none)]:min-h-11"
        >
          <Monitor size={13} strokeWidth={1.8} aria-hidden="true" />
          <span>下载 Windows 桌面版</span>
          <span className="font-mono text-faint">v{download.version}</span>
        </a>
      </div>
    );
  }

  return (
    <a
      {...linkProps}
      data-testid="landing-hero-desktop-download"
      className={cn(
        buttonVariants({ variant: "ghost", shape: "pill", size: "sm" }),
        "gap-1.5 text-muted hover:bg-hover hover:text-fg",
        className,
      )}
    >
      <Download size={13.5} strokeWidth={1.85} aria-hidden="true" />
      <span>下载 Windows 桌面版</span>
      <span className="font-mono text-caption text-faint">v{download.version}</span>
    </a>
  );
}
