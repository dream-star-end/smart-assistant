import { Download, Monitor } from "lucide-react";
import { useEffect, useState } from "react";
import { useClientEnv } from "../hooks/useClientEnv";
import { useDesktopRelease } from "../hooks/useDesktopRelease";
import {
  type DesktopArch,
  detectMacArchSync,
  detectVisitorMacArch,
  resolveDesktopDownloadPage,
  resolveVisitorDownloads,
  type ResolvedPlatformDownload,
} from "../lib/desktopClientEnv";
import { cn } from "../lib/utils";
import { Button, buttonVariants } from "./ui";

export interface DesktopDownloadLinkProps {
  variant: "landing-hero" | "landing-footer" | "auth-gate";
  className?: string;
}

function buildLinkProps(download: ResolvedPlatformDownload) {
  return { href: download.href ?? undefined, download: download.fileName };
}

/**
 * 克制的桌面版轻入口，共享 useDesktopRelease 缓存；
 * 按访客操作系统优先推荐 macOS / Windows 安装包，架构未知时为 macOS 并列提供 Apple Silicon 与 Intel 入口；
 * 桌面壳内隐藏。缺包或离线时允许在原页面重试，不将发布页伪装成安装包。
 */
export function DesktopDownloadLink({ variant, className }: DesktopDownloadLinkProps) {
  const env = useClientEnv();
  const runningInDesktop = env.isDesktopApp;
  const { release, loading, refresh } = useDesktopRelease({ enabled: !runningInDesktop });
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

  if (env.visitorOs === "linux" && !primary?.href) {
    const releasePage = resolveDesktopDownloadPage(release);
    if (!releasePage) return null;
    if (variant === "landing-footer") {
      return (
        <a
          href={releasePage}
          target="_blank"
          rel="noopener noreferrer"
          data-testid="landing-footer-desktop-download"
          className={cn(className)}
        >
          Windows / macOS 桌面版
        </a>
      );
    }
    if (variant === "auth-gate") {
      return (
        <div className={cn("flex flex-col items-center gap-1", className)}>
          <a
            href={releasePage}
            target="_blank"
            rel="noopener noreferrer"
            data-testid="auth-desktop-download"
            className="inline-flex items-center gap-1.5 rounded-full px-3 py-1 text-caption text-muted transition-colors hover:bg-hover hover:text-fg focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring [@media(hover:none)]:min-h-11"
          >
            <Monitor size={13} strokeWidth={1.8} aria-hidden="true" />
            <span>查看 Windows / macOS 桌面版</span>
          </a>
          <span data-testid="desktop-download-value-prop" className="text-caption text-faint">
            直接读写电脑本地文件与项目，免反复上传
          </span>
        </div>
      );
    }
    return (
      <>
        <a
          href={releasePage}
          target="_blank"
          rel="noopener noreferrer"
          data-testid="landing-hero-desktop-download"
          className={cn(
            buttonVariants({ variant: "ghost", shape: "pill", size: "sm" }),
            "gap-1.5 text-muted hover:bg-hover hover:text-fg",
            className,
          )}
        >
          <Download size={13.5} strokeWidth={1.85} aria-hidden="true" />
          <span>查看 Windows / macOS 桌面版</span>
        </a>
      </>
    );
  }

  if (!primary?.href) {
    if (loading || variant === "landing-footer" || release?.edition === "personal" ||
      (env.visitorOs !== "win32" && env.visitorOs !== "darwin")) return null;
    return (
      <Button
        type="button" size="sm" variant="ghost"
        onClick={() => void refresh()}
        className={cn("text-caption text-muted max-sm:min-h-11", className)}
      >
        {release ? "暂无匹配的安装包" : "无法获取桌面版"}，重试
      </Button>
    );
  }

  const showDualMac = Boolean(
    env.visitorOs === "darwin" &&
      macArch === null &&
      primary.isDirect &&
      secondaryMac?.isDirect &&
      secondaryMac.href,
  );
  const primaryLinkProps = buildLinkProps(primary);
  const secondaryLinkProps = showDualMac && secondaryMac ? buildLinkProps(secondaryMac) : null;
  const primaryChipLabel =
    primary.platform === "darwin-x64" ? "Intel 芯片" : "Apple 芯片";
  const secondaryChipLabel =
    secondaryMac?.platform === "darwin-x64" ? "Intel 芯片" : "Apple 芯片";
  const primaryButtonText = showDualMac
    ? `下载 macOS 版（${primaryChipLabel}）`
    : `下载 ${primary.label} 桌面版`;
  const secondaryButtonText = `下载 macOS 版（${secondaryChipLabel}）`;

  if (variant === "landing-footer") {
    return (
      <>
        <a
          {...primaryLinkProps}
          data-testid="landing-footer-desktop-download"
          className={cn(className)}
        >
          {showDualMac ? `macOS 版（${primaryChipLabel}）` : `${primary.label} 桌面版`}
        </a>
        {showDualMac && secondaryLinkProps && (
          <a
            {...secondaryLinkProps}
            data-testid="landing-footer-desktop-download-intel"
            className={cn(className)}
          >
            macOS 版（{secondaryChipLabel}）
          </a>
        )}
      </>
    );
  }

  if (variant === "auth-gate") {
    return (
      <div className={cn("flex flex-col items-center gap-1", className)}>
        <div className="flex flex-wrap items-center justify-center gap-1.5">
          <a
            {...primaryLinkProps}
            data-testid="auth-desktop-download"
            className="inline-flex items-center gap-1.5 rounded-full px-3 py-1 text-caption text-muted transition-colors hover:bg-hover hover:text-fg focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring [@media(hover:none)]:min-h-11"
          >
            <Monitor size={13} strokeWidth={1.8} aria-hidden="true" />
            <span>{primaryButtonText}</span>
          </a>
          {showDualMac && secondaryLinkProps && (
            <a
              {...secondaryLinkProps}
              data-testid="auth-desktop-download-intel"
              className="inline-flex items-center gap-1.5 rounded-full px-3 py-1 text-caption text-muted transition-colors hover:bg-hover hover:text-fg focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring [@media(hover:none)]:min-h-11"
            >
              <span>{secondaryButtonText}</span>
            </a>
          )}
        </div>
        <span data-testid="desktop-download-value-prop" className="text-caption text-faint">
          直接读写电脑本地文件与项目，免反复上传
        </span>
      </div>
    );
  }

  return (
    <>
      <a
        {...primaryLinkProps}
        data-testid="landing-hero-desktop-download"
        title="直接读写电脑本地文件与项目，免反复上传"
        className={cn(
          buttonVariants({ variant: "ghost", shape: "pill", size: "sm" }),
          "gap-1.5 text-muted hover:bg-hover hover:text-fg",
          className,
        )}
      >
        <Download size={13.5} strokeWidth={1.85} aria-hidden="true" />
        <span>{primaryButtonText}</span>
      </a>
      {showDualMac && secondaryLinkProps && (
        <a
          {...secondaryLinkProps}
          data-testid="landing-hero-desktop-download-intel"
          title="直接读写电脑本地文件与项目，免反复上传"
          className={cn(
            buttonVariants({ variant: "ghost", shape: "pill", size: "sm" }),
            "gap-1.5 text-muted hover:bg-hover hover:text-fg",
            className,
          )}
        >
          <Download size={13.5} strokeWidth={1.85} aria-hidden="true" />
          <span>{secondaryButtonText}</span>
        </a>
      )}
      <span
        data-testid="desktop-download-value-prop"
        className="basis-full text-center text-caption text-faint"
      >
        直接读写电脑本地文件与项目，免反复上传
      </span>
    </>
  );
}
