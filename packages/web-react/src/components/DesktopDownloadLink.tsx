import { Download, Monitor } from "lucide-react";
import { useEffect, useState } from "react";
import { useClientEnv } from "../hooks/useClientEnv";
import { useDesktopRelease } from "../hooks/useDesktopRelease";
import {
  type DesktopArch,
  detectMacArchSync,
  detectVisitorMacArch,
  resolveVisitorDownloads,
  type ResolvedPlatformDownload,
} from "../lib/desktopClientEnv";
import { cn } from "../lib/utils";
import { buttonVariants } from "./ui";

export interface DesktopDownloadLinkProps {
  variant: "landing-hero" | "landing-footer" | "auth-gate";
  className?: string;
}

function buildLinkProps(download: ResolvedPlatformDownload) {
  return download.isDirect
    ? { href: download.href ?? undefined, download: download.fileName }
    : {
        href: download.href ?? undefined,
        target: "_blank" as const,
        rel: "noopener noreferrer",
      };
}

/**
 * 克制的桌面版轻入口，共享 useDesktopRelease 缓存；
 * 按访客操作系统优先推荐 macOS / Windows 安装包，架构未知时为 macOS 并列提供 Apple Silicon 与 Intel 入口；
 * 若当前已在桌面端运行或服务端未提供有效下载链接，则静默不渲染，绝不出现死链。
 */
export function DesktopDownloadLink({ variant, className }: DesktopDownloadLinkProps) {
  const env = useClientEnv();
  const runningInDesktop = env.isDesktopApp;
  const { release } = useDesktopRelease({ enabled: !runningInDesktop });
  const [macArch, setMacArch] = useState<DesktopArch | null>(() => detectMacArchSync());

  useEffect(() => {
    if (runningInDesktop || env.visitorOs !== "darwin") {
      setMacArch(null);
      return;
    }
    let alive = true;
    const syncArch = detectMacArchSync();
    setMacArch(syncArch);
    if (syncArch) return;
    void detectVisitorMacArch().then((detected) => {
      if (alive && detected) setMacArch(detected);
    });
    return () => {
      alive = false;
    };
  }, [runningInDesktop, env.visitorOs]);

  if (runningInDesktop) return null;

  const { primary, secondaryMac } = resolveVisitorDownloads(release, {
    visitorOs: env.visitorOs,
    macArch,
  });
  if (!primary?.href) return null;

  const showDualMac = Boolean(
    env.visitorOs === "darwin" &&
      macArch === null &&
      primary.isDirect &&
      secondaryMac?.isDirect &&
      secondaryMac.href,
  );
  const primaryLinkProps = buildLinkProps(primary);
  const secondaryLinkProps = showDualMac && secondaryMac ? buildLinkProps(secondaryMac) : null;
  const primaryLabel = showDualMac
    ? primary.platform === "darwin-x64"
      ? "macOS (Intel)"
      : "macOS (Apple Silicon)"
    : primary.label;
  const secondaryLabel =
    secondaryMac?.platform === "darwin-x64" ? "Intel Mac" : "Apple Silicon";

  if (variant === "landing-footer") {
    return (
      <>
        <a
          {...primaryLinkProps}
          data-testid="landing-footer-desktop-download"
          className={cn(className)}
        >
          {primaryLabel} 桌面版
        </a>
        {showDualMac && secondaryLinkProps && (
          <a
            {...secondaryLinkProps}
            data-testid="landing-footer-desktop-download-intel"
            className={cn(className)}
          >
            macOS 桌面版 ({secondaryLabel})
          </a>
        )}
      </>
    );
  }

  if (variant === "auth-gate") {
    return (
      <div className={cn("flex flex-wrap items-center justify-center gap-1.5", className)}>
        <a
          {...primaryLinkProps}
          data-testid="auth-desktop-download"
          className="inline-flex items-center gap-1.5 rounded-full px-3 py-1 text-caption text-muted transition-colors hover:bg-hover hover:text-fg focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring [@media(hover:none)]:min-h-11"
        >
          <Monitor size={13} strokeWidth={1.8} aria-hidden="true" />
          <span>下载 {primaryLabel} 桌面版</span>
          <span className="font-mono text-faint">v{primary.version}</span>
        </a>
        {showDualMac && secondaryLinkProps && (
          <a
            {...secondaryLinkProps}
            data-testid="auth-desktop-download-intel"
            className="inline-flex items-center gap-1 rounded-full px-2.5 py-1 text-caption text-muted transition-colors hover:bg-hover hover:text-fg focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring [@media(hover:none)]:min-h-11"
          >
            <span>{secondaryLabel}</span>
          </a>
        )}
      </div>
    );
  }

  return (
    <>
      <a
        {...primaryLinkProps}
        data-testid="landing-hero-desktop-download"
        className={cn(
          buttonVariants({ variant: "ghost", shape: "pill", size: "sm" }),
          "gap-1.5 text-muted hover:bg-hover hover:text-fg",
          className,
        )}
      >
        <Download size={13.5} strokeWidth={1.85} aria-hidden="true" />
        <span>下载 {primaryLabel} 桌面版</span>
        <span className="font-mono text-caption text-faint">v{primary.version}</span>
      </a>
      {showDualMac && secondaryLinkProps && (
        <a
          {...secondaryLinkProps}
          data-testid="landing-hero-desktop-download-intel"
          className={cn(
            buttonVariants({ variant: "ghost", shape: "pill", size: "sm" }),
            "gap-1 text-muted hover:bg-hover hover:text-fg",
            className,
          )}
        >
          <Download size={12.5} strokeWidth={1.85} aria-hidden="true" />
          <span>{secondaryLabel}</span>
        </a>
      )}
    </>
  );
}
