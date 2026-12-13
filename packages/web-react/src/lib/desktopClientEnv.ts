import type { DesktopReleaseLatest } from "./api/desktopApi";

const DESKTOP_UA_RE = /\b(ClarvyDesktop|OpenClaudeDesktop|Electron)\/\d+/i;
const SAFE_HTTP_URL_RE = /^https?:\/\//i;

/**
 * 检测当前网页是否运行在从简 / OpenClaude Electron 桌面壳内。
 * productView 刻意不注入 preload/IPC，仅依赖标准 User-Agent 识别。
 */
export function isRunningInDesktopApp(userAgent?: string): boolean {
  const ua =
    typeof userAgent === "string"
      ? userAgent
      : typeof navigator !== "undefined" && typeof navigator.userAgent === "string"
        ? navigator.userAgent
        : "";
  return DESKTOP_UA_RE.test(ua);
}

export function isSafeHttpUrl(url: string | null | undefined): url is string {
  if (typeof url !== "string") return false;
  const trimmed = url.trim();
  return SAFE_HTTP_URL_RE.test(trimmed);
}

export interface ResolvedWindowsDownload {
  href: string | null;
  isDirect: boolean;
  fileName: string;
  version: string;
  sha256: string | null;
  size: number | null;
  signed: boolean;
}

export function resolveWindowsDownload(
  release: DesktopReleaseLatest | null,
): ResolvedWindowsDownload | null {
  if (!release) return null;
  const win = release.platforms?.["win32-x64"];
  const version = release.version?.trim() || "0.5.0";
  const fileName = win?.fileName?.trim() || `Clarvy-Setup-${version}-x64.exe`;
  const directUrl = release.configured && isSafeHttpUrl(win?.url) ? win.url.trim() : null;
  const fallbackUrl = isSafeHttpUrl(release.releasePageUrl) ? release.releasePageUrl.trim() : null;
  return {
    href: directUrl ?? fallbackUrl,
    isDirect: Boolean(directUrl),
    fileName,
    version,
    sha256: typeof win?.sha256 === "string" && win.sha256.trim() ? win.sha256.trim() : null,
    size: typeof win?.size === "number" && Number.isFinite(win.size) && win.size > 0 ? win.size : null,
    signed: win?.signed === true,
  };
}

export function formatDesktopFileSize(bytes: number | null | undefined): string | null {
  if (typeof bytes !== "number" || !Number.isFinite(bytes) || bytes <= 0) return null;
  if (bytes >= 1024 * 1024 * 1024) {
    return `${(bytes / (1024 * 1024 * 1024)).toFixed(2)} GB`;
  }
  if (bytes >= 1024 * 1024) {
    return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
  }
  if (bytes >= 1024) {
    return `${Math.round(bytes / 1024)} KB`;
  }
  return `${bytes} B`;
}
