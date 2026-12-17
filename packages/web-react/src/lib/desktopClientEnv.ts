import type { DesktopReleaseLatest, DesktopReleasePlatformAsset } from "./api/desktopApi";

const DESKTOP_UA_RE = /\b(ClarvyDesktop|OpenClaudeDesktop)\/\d+/i;
const DESKTOP_VERSION_RE =
  /\b(?:ClarvyDesktop|OpenClaudeDesktop)\/([0-9]+(?:\.[0-9]+){1,3}(?:-[A-Za-z0-9._-]+)?)/i;
const DESKTOP_PLATFORM_RE =
  /\b(?:ClarvyDesktop|OpenClaudeDesktop)\/[^\s]+\s*\(\s*(win32|darwin|linux)\b/i;
const MOBILE_UA_RE = /\b(?:iPhone|iPad|iPod|Android|Mobile|Windows Phone)\b/i;
const SAFE_HTTP_URL_RE = /^https?:\/\//i;
const SAFE_SESSION_ID_RE = /^[A-Za-z0-9_-]{1,64}$/;
const CONTROL_CHAR_RE = /[\u0000-\u001f\u007f]/;

export type ClientSurface = "desktop" | "web";
export type DesktopPlatform = "win32" | "darwin" | "linux";
export type VisitorOs = "win32" | "darwin" | "linux" | "other";

export interface ClientCapabilities {
  hasLandingPage: boolean;
  showDesktopDownloadPromo: boolean;
  browserOAuthLogin: boolean;
  nativeShellSettings: boolean;
  nativeLocalHost: boolean;
  canOpenInDesktop: boolean;
}

export interface ClientEnvironment {
  surface: ClientSurface;
  isDesktopApp: boolean;
  desktopPlatform: DesktopPlatform | null;
  desktopVersion: string | null;
  visitorOs: VisitorOs;
  capabilities: ClientCapabilities;
}

export type DesktopShellAction =
  | "browser-login"
  | "settings"
  | "local-host"
  | "open-project"
  | "check-update"
  | { type: "open-in-browser"; path: string };

const SURFACE_ROOT_CLASSES = [
  "oc-surface-desktop",
  "oc-surface-web",
  "oc-desktop-win32",
  "oc-desktop-darwin",
  "oc-desktop-linux",
] as const;

function readUserAgent(userAgent?: string): string {
  if (typeof userAgent === "string") return userAgent;
  if (typeof navigator !== "undefined" && typeof navigator.userAgent === "string") {
    return navigator.userAgent;
  }
  return "";
}

function normalizeSafeRelativePath(path: string | null | undefined): string | null {
  if (typeof path !== "string") return null;
  const trimmed = path.trim();
  if (!trimmed.startsWith("/") || trimmed.startsWith("//")) return null;
  if (trimmed.includes("\\") || CONTROL_CHAR_RE.test(trimmed)) return null;
  return trimmed;
}

function parseDesktopPlatformToken(ua: string): DesktopPlatform | null {
  const match = DESKTOP_PLATFORM_RE.exec(ua);
  const raw = match?.[1]?.toLowerCase();
  if (raw === "win32" || raw === "darwin" || raw === "linux") return raw;
  return null;
}

function parseVisitorOs(ua: string, explicitUa: boolean): VisitorOs {
  const explicitDesktopPlatform = parseDesktopPlatformToken(ua);
  if (explicitDesktopPlatform) return explicitDesktopPlatform;
  if (MOBILE_UA_RE.test(ua)) return "other";
  if (/\b(?:Win32|Win64|Windows NT|WOW64|Windows)\b/i.test(ua)) return "win32";
  if (/\b(?:Macintosh|Mac OS X|MacIntel|Darwin)\b/i.test(ua)) return "darwin";
  if (/\b(?:Linux|X11)\b/i.test(ua)) return "linux";
  if (!explicitUa && typeof navigator !== "undefined" && typeof navigator.platform === "string") {
    const plat = navigator.platform;
    if (/^Win/i.test(plat)) return "win32";
    if (/^Mac/i.test(plat)) return "darwin";
    if (/^Linux/i.test(plat)) return "linux";
  }
  return "other";
}

/**
 * 检测当前网页是否运行在从简 / OpenClaude Electron 桌面壳内。
 * productView 刻意不注入 preload/IPC，仅依赖标准 User-Agent 识别。
 */
export function isRunningInDesktopApp(userAgent?: string): boolean {
  return DESKTOP_UA_RE.test(readUserAgent(userAgent));
}

export function getClientEnvironment(userAgent?: string): ClientEnvironment {
  const explicitUa = typeof userAgent === "string";
  const ua = readUserAgent(userAgent);
  const isDesktopApp = DESKTOP_UA_RE.test(ua);
  const surface: ClientSurface = isDesktopApp ? "desktop" : "web";
  const versionMatch = DESKTOP_VERSION_RE.exec(ua);
  const desktopVersion = isDesktopApp && versionMatch?.[1] ? versionMatch[1] : null;
  const visitorOs = parseVisitorOs(ua, explicitUa);
  const desktopPlatform: DesktopPlatform | null = isDesktopApp
    ? (parseDesktopPlatformToken(ua) ?? (visitorOs !== "other" ? visitorOs : null))
    : null;
  const isMobile = MOBILE_UA_RE.test(ua);

  return {
    surface,
    isDesktopApp,
    desktopPlatform,
    desktopVersion,
    visitorOs,
    capabilities: {
      hasLandingPage: !isDesktopApp,
      showDesktopDownloadPromo: !isDesktopApp,
      browserOAuthLogin: isDesktopApp,
      nativeShellSettings: isDesktopApp,
      nativeLocalHost: isDesktopApp,
      canOpenInDesktop: !isDesktopApp && !isMobile,
    },
  };
}

export function resolveDesktopShellActionPath(action: DesktopShellAction): string {
  if (action === "browser-login") return "/__desktop/auth/browser-login";
  if (action === "settings") return "/__desktop/settings";
  if (action === "open-project") return "/__desktop/open-project";
  if (action === "local-host") return "/__desktop/local-host";
  if (action === "check-update") return "/__desktop/check-update";
  const safePath = normalizeSafeRelativePath(action.path) ?? "/";
  return `/__desktop/open-in-browser?path=${encodeURIComponent(safePath)}`;
}

/**
 * 在桌面端通过零 preload 同源 window.open 触发 Electron 宿主原生动作。
 * 宿主 setWindowOpenHandler 会同步拦截 `/__desktop/*` 并返回 deny，零闪烁、零新窗。
 */
export function triggerDesktopShellAction(action: DesktopShellAction): boolean {
  if (!isRunningInDesktopApp() || typeof window === "undefined") return false;
  const targetPath = resolveDesktopShellActionPath(action);
  try {
    window.open(targetPath, "_blank");
    return true;
  } catch {
    return false;
  }
}

export function buildOpenInDesktopUrl(opts?: {
  sessionId?: string | null;
  panel?: "settings" | null;
  path?: string | null;
}): string {
  const sessionId = typeof opts?.sessionId === "string" ? opts.sessionId.trim() : "";
  if (sessionId && SAFE_SESSION_ID_RE.test(sessionId)) {
    return `openclaude://chat/${sessionId}`;
  }
  if (opts?.panel === "settings") {
    return "openclaude://settings";
  }
  const safePath = normalizeSafeRelativePath(opts?.path);
  if (safePath) {
    return `openclaude://open?path=${encodeURIComponent(safePath)}`;
  }
  return "openclaude://open?path=%2F";
}

export function applyClientEnvRootClasses(
  userAgent?: string,
  root?: HTMLElement | null,
): ClientEnvironment {
  const env = getClientEnvironment(userAgent);
  const target = root ?? (typeof document !== "undefined" ? document.documentElement : null);
  if (target) {
    target.classList.remove(...SURFACE_ROOT_CLASSES);
    target.classList.add(env.isDesktopApp ? "oc-surface-desktop" : "oc-surface-web");
    if (env.isDesktopApp && env.desktopPlatform) {
      target.classList.add(`oc-desktop-${env.desktopPlatform}`);
    }
  }
  return env;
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

export type DesktopDownloadPlatformKey = "win32-x64" | "darwin-arm64";

export interface ResolvedPlatformDownload extends ResolvedWindowsDownload {
  platform: DesktopDownloadPlatformKey;
  label: string;
  archLabel: string;
}

export interface ResolvedPlatformDownloads {
  version: string;
  releasePageUrl: string | null;
  windows: ResolvedPlatformDownload | null;
  macos: ResolvedPlatformDownload | null;
}

function resolvePlatformAsset(opts: {
  release: DesktopReleaseLatest;
  asset: DesktopReleasePlatformAsset | undefined;
  platform: DesktopDownloadPlatformKey;
  label: string;
  archLabel: string;
  defaultFileName: string;
  requireConfiguredFlag: boolean;
}): ResolvedPlatformDownload {
  const version = opts.release.version?.trim() || "0.5.0";
  const fileName = opts.asset?.fileName?.trim() || opts.defaultFileName;
  const allowDirect = opts.requireConfiguredFlag ? opts.release.configured : true;
  const directUrl = allowDirect && isSafeHttpUrl(opts.asset?.url) ? opts.asset.url.trim() : null;
  const fallbackUrl = isSafeHttpUrl(opts.release.releasePageUrl)
    ? opts.release.releasePageUrl.trim()
    : null;
  return {
    platform: opts.platform,
    label: opts.label,
    archLabel: opts.archLabel,
    href: directUrl ?? fallbackUrl,
    isDirect: Boolean(directUrl),
    fileName,
    version,
    sha256:
      typeof opts.asset?.sha256 === "string" && opts.asset.sha256.trim()
        ? opts.asset.sha256.trim()
        : null,
    size:
      typeof opts.asset?.size === "number" &&
      Number.isFinite(opts.asset.size) &&
      opts.asset.size > 0
        ? opts.asset.size
        : null,
    signed: opts.asset?.signed === true,
  };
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

export function resolvePlatformDownloads(
  release: DesktopReleaseLatest | null,
): ResolvedPlatformDownloads | null {
  if (!release) return null;
  const version = release.version?.trim() || "0.5.0";
  const releasePageUrl = isSafeHttpUrl(release.releasePageUrl)
    ? release.releasePageUrl.trim()
    : null;
  const winAsset = release.platforms?.["win32-x64"];
  const macAsset = release.platforms?.["darwin-arm64"];

  const windows = winAsset
    ? resolvePlatformAsset({
        release,
        asset: winAsset,
        platform: "win32-x64",
        label: "Windows",
        archLabel: "Windows 10 / 11 (x64)",
        defaultFileName: `Clarvy-Setup-${version}-x64.exe`,
        requireConfiguredFlag: true,
      })
    : null;

  const macos = macAsset
    ? resolvePlatformAsset({
        release,
        asset: macAsset,
        platform: "darwin-arm64",
        label: "macOS",
        archLabel: "Apple Silicon (arm64)",
        defaultFileName: `Clarvy-${version}-arm64.dmg`,
        requireConfiguredFlag: false,
      })
    : null;

  return {
    version,
    releasePageUrl,
    windows,
    macos,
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

interface ParsedSemver {
  major: number;
  minor: number;
  patch: number;
  prerelease: (number | string)[];
}

const SEMVER_RE =
  /^[vV]?(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-([0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*))?(?:\+[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*)?$/;

function parseSemver(raw: string | null | undefined): ParsedSemver | null {
  if (typeof raw !== "string") return null;
  const trimmed = raw.trim();
  if (!trimmed) return null;
  const match = SEMVER_RE.exec(trimmed);
  if (!match) return null;
  const major = Number(match[1]);
  const minor = Number(match[2]);
  const patch = Number(match[3]);
  if (!Number.isSafeInteger(major) || !Number.isSafeInteger(minor) || !Number.isSafeInteger(patch)) {
    return null;
  }
  const prerelease: (number | string)[] = [];
  if (match[4]) {
    for (const part of match[4].split(".")) {
      if (/^\d+$/.test(part)) {
        if (part.length > 1 && part.startsWith("0")) return null;
        const num = Number(part);
        if (!Number.isSafeInteger(num)) return null;
        prerelease.push(num);
      } else {
        prerelease.push(part);
      }
    }
  }
  return { major, minor, patch, prerelease };
}

function compareSemver(a: ParsedSemver, b: ParsedSemver): number {
  if (a.major !== b.major) return a.major < b.major ? -1 : 1;
  if (a.minor !== b.minor) return a.minor < b.minor ? -1 : 1;
  if (a.patch !== b.patch) return a.patch < b.patch ? -1 : 1;

  const aPre = a.prerelease;
  const bPre = b.prerelease;
  if (aPre.length === 0 && bPre.length === 0) return 0;
  if (aPre.length === 0) return 1;
  if (bPre.length === 0) return -1;

  const len = Math.min(aPre.length, bPre.length);
  for (let i = 0; i < len; i++) {
    const left = aPre[i]!;
    const right = bPre[i]!;
    if (left === right) continue;
    const leftIsNum = typeof left === "number";
    const rightIsNum = typeof right === "number";
    if (leftIsNum && rightIsNum) return left < right ? -1 : 1;
    if (leftIsNum !== rightIsNum) return leftIsNum ? -1 : 1;
    return String(left) < String(right) ? -1 : 1;
  }
  if (aPre.length === bPre.length) return 0;
  return aPre.length < bPre.length ? -1 : 1;
}

export function isNewerDesktopVersion(
  currentVersion: string | null | undefined,
  latestVersion: string | null | undefined,
): boolean {
  const current = parseSemver(currentVersion);
  const latest = parseSemver(latestVersion);
  if (!current || !latest) return false;
  return compareSemver(latest, current) > 0;
}
