import type { DesktopReleaseLatest, DesktopReleasePlatformAsset } from "./api/desktopApi";

const DESKTOP_UA_RE = /\b(ClarvyDesktop|OpenClaudeDesktop)\/\d+/i;
const DESKTOP_VERSION_RE =
  /\b(?:ClarvyDesktop|OpenClaudeDesktop)\/([0-9]+(?:\.[0-9]+){1,3}(?:-[A-Za-z0-9._-]+)?)/i;
const DESKTOP_PLATFORM_RE =
  /\b(?:ClarvyDesktop|OpenClaudeDesktop)\/[^\s]+\s*\(\s*(win32|darwin|linux)\b/i;
const DESKTOP_ARCH_RE =
  /\b(?:ClarvyDesktop|OpenClaudeDesktop)\/[^\s]+\s*\(\s*(?:win32|darwin|linux)\s*;\s*(x64|arm64)\b/i;
const MOBILE_UA_RE = /\b(?:iPhone|iPad|iPod|Android|Mobile|Windows Phone)\b/i;
const SAFE_HTTP_URL_RE = /^https?:\/\//i;
const SHA256_HEX_RE = /^[a-f0-9]{64}$/i;
const SAFE_SESSION_ID_RE = /^[A-Za-z0-9_-]{1,64}$/;
const CONTROL_CHAR_RE = /[\u0000-\u001f\u007f]/;

export const OFFICIAL_DESKTOP_UPDATE_ORIGIN = "https://claudeai.chat";
export const DESKTOP_UPDATE_STATE_EVENT = "clarvy:desktop-update-state";
export const NATIVE_AUTH_FAILED_EVENT = "clarvy:native-auth-failed";

export type ClientSurface = "desktop" | "web";
export type DesktopPlatform = "win32" | "darwin" | "linux";
export type DesktopArch = "x64" | "arm64";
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
  desktopArch: DesktopArch | null;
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
  | { type: "open-in-browser"; path: string }
  /** 为项目选择 / 更换本机文件夹（桌面弹原生选择框）。projectId = ChatProject.id。 */
  | { type: "bind-project-folder"; projectId: string }
  | { type: "unbind-project-folder"; projectId: string }
  /** 在访达 / 资源管理器中打开项目已关联的本机文件夹。 */
  | { type: "reveal-project-folder"; projectId: string };

/** 桌面壳完成项目文件夹关联 / 取消 / 失败后在产品页派发的事件。 */
export const PROJECT_FOLDER_BOUND_EVENT = "clarvy:project-folder-bound";
/** 桌面设备状态（含项目文件夹绑定）变化。 */
export const DESKTOP_DEVICES_CHANGED_EVENT = "clarvy:devices-changed";

export interface ProjectFolderBoundDetail {
  projectId: string;
  ok: boolean;
  cancelled: boolean;
  action: "bind" | "unbind" | "reveal";
  folderName: string | null;
  deviceId: string | null;
  /** 桌面侧短错误码（login-required / workspace-failed / no-permission …）。 */
  error: string | null;
}

export function parseProjectFolderBoundDetail(raw: unknown): ProjectFolderBoundDetail | null {
  if (!raw || typeof raw !== "object") return null;
  const d = raw as Record<string, unknown>;
  if (typeof d.projectId !== "string" || !d.projectId) return null;
  const action = d.action === "unbind" || d.action === "reveal" ? d.action : "bind";
  return {
    projectId: d.projectId,
    ok: d.ok === true,
    cancelled: d.cancelled === true,
    action,
    folderName: typeof d.folderName === "string" && d.folderName.trim() ? d.folderName.trim() : null,
    deviceId: typeof d.deviceId === "string" && d.deviceId ? d.deviceId : null,
    error: typeof d.error === "string" && d.error ? d.error : null,
  };
}

/** 桌面设备接口错误码 → 白话中文提示。未命中返回 null，由调用方走通用兜底。 */
export function desktopDeviceErrorByCode(code: unknown): string | null {
  if (typeof code !== "string") return null;
  switch (code.trim().toUpperCase()) {
    case "DESKTOP_KILLSWITCH":
      return "本机连接服务正在临时维护，请稍后再试或先在云端对话";
    case "NO_LIVE_DEVICE":
    case "DEVICE_NOT_FOUND":
      return "这台电脑已移除或授权失效，请重新启用";
    case "DEVICE_LIMIT":
      return "绑定的电脑已达上限，请先移除不再使用的电脑";
    case "DESKTOP_NOT_ENTITLED":
      return "当前账号暂未开通「我的电脑」功能";
    case "ENROLL_INVALID":
      return "授权链接已过期，请在桌面版重新发起";
    case "RATE_LIMITED":
      return "操作过于频繁，请稍后再试";
    default:
      return null;
  }
}

/** 桌面侧错误码 → 中文提示。路径校验类错误桌面已弹原生提示，返回 null 避免重复。 */
export function projectFolderErrorMessage(code: string | null): string | null {
  switch (code) {
    case null:
      return null;
    case "invalid-path":
    case "home-or-drive-root":
    case "not-directory":
    case "no-permission":
    case "protected-root":
      return null;
    case "login-required":
      return "请先在桌面版登录并连接这台电脑，再关联本机文件夹";
    case "profile-changed":
      return "账号已切换，请重新操作";
    default:
      return "没能关联本机文件夹，请稍后重试";
  }
}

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

function parseDesktopArchToken(ua: string): DesktopArch | null {
  const match = DESKTOP_ARCH_RE.exec(ua);
  const raw = match?.[1]?.toLowerCase();
  if (raw === "x64" || raw === "arm64") return raw;
  return null;
}

interface NavigatorUADataLike {
  getHighEntropyValues?: (hints: string[]) => Promise<{ architecture?: string }>;
}

/**
 * 同步检查 UA 是否携带明确的 macOS 架构标记。
 * 浏览器常将 macOS UA 冻结为 "Intel Mac OS X"，无法仅凭 UA 区分 Apple Silicon 与 Intel，
 * 未知时返回 null，交给界面并列展示两种架构。
 */
export function detectMacArchSync(userAgent?: string): DesktopArch | null {
  const ua = readUserAgent(userAgent);
  const desktopArch = parseDesktopArchToken(ua);
  if (desktopArch) return desktopArch;
  if (/\b(?:arm64|aarch64|apple\s*silicon)\b/i.test(ua)) return "arm64";
  return null;
}

/**
 * 在支持的浏览器中读取 User-Agent Client Hints 区分 Apple Silicon 与 Intel Mac；
 * 不可用或被隐私策略拦截时安全返回 null。
 */
export async function detectVisitorMacArch(userAgent?: string): Promise<DesktopArch | null> {
  const sync = detectMacArchSync(userAgent);
  if (sync) return sync;
  if (typeof navigator === "undefined") return null;
  const uaData = (navigator as Navigator & { userAgentData?: NavigatorUADataLike }).userAgentData;
  if (typeof uaData?.getHighEntropyValues !== "function") return null;
  try {
    const hints = await uaData.getHighEntropyValues(["architecture"]);
    const arch = typeof hints?.architecture === "string" ? hints.architecture.toLowerCase() : "";
    if (arch === "arm" || arch === "arm64" || arch === "aarch64") return "arm64";
    if (arch === "x86" || arch === "x86_64" || arch === "x64") return "x64";
  } catch {
    // High-entropy UA hints may be blocked by browser privacy settings; fall back to dual-arch choice.
  }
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
  const desktopArch: DesktopArch | null = isDesktopApp ? parseDesktopArchToken(ua) : null;
  const isMobile = MOBILE_UA_RE.test(ua);

  return {
    surface,
    isDesktopApp,
    desktopPlatform,
    desktopArch,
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
  if (action.type !== "open-in-browser") {
    const base = `/__desktop/open-project?projectId=${encodeURIComponent(action.projectId)}`;
    if (action.type === "unbind-project-folder") return `${base}&action=unbind`;
    if (action.type === "reveal-project-folder") return `${base}&action=reveal`;
    return base;
  }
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

export type DesktopDownloadPlatformKey = "win32-x64" | "darwin-arm64" | "darwin-x64";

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
  macosX64: ResolvedPlatformDownload | null;
}

export interface ResolvedVisitorDownloads {
  primary: ResolvedPlatformDownload | null;
  secondaryMac: ResolvedPlatformDownload | null;
  others: ResolvedPlatformDownload[];
}

export interface DesktopShellUpdateHint {
  canDownloadInApp: boolean;
  externalOnly: boolean;
  releasePageUrl?: string | null;
}

export interface DesktopUpdateCapability {
  hasNewVersion: boolean;
  latestVersion: string | null;
  canDownloadInApp: boolean;
  externalOnly: boolean;
  releasePageUrl: string | null;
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
  const fallbackUrl = opts.release.edition !== "personal" && isSafeHttpUrl(opts.release.releasePageUrl)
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

// Old servers have no edition field. A stale personal release must not
// leak into the landing page, login screen or settings on another site.
function matchesDownloadSite(release: DesktopReleaseLatest): boolean {
  if (release.edition !== "personal") return true;
  if (!release.installOrigin || typeof location === "undefined" ||
    release.installOrigin === OFFICIAL_DESKTOP_UPDATE_ORIGIN) return false;
  if (release.installOrigin === location.origin) return true;
  // Only this exact web response can advertise an IP-targeted installer
  // through its temporary personal web URL. Never change desktop trust.
  return release.downloadOrigin === location.origin &&
    /^https:\/\/[a-z0-9-]+\.trycloudflare\.com$/.test(location.origin) &&
    /^https:\/\/(?:[0-9]{1,3}\.){3}[0-9]{1,3}$/.test(release.installOrigin);
}

export function resolveWindowsDownload(
  release: DesktopReleaseLatest | null,
): ResolvedWindowsDownload | null {
  if (!release || !matchesDownloadSite(release)) return null;
  const win = release.platforms?.["win32-x64"];
  const version = release.version?.trim() || "0.5.0";
  const fileName = win?.fileName?.trim() || `Clarvy-Setup-${version}-x64.exe`;
  const directUrl = release.configured && isSafeHttpUrl(win?.url) ? win.url.trim() : null;
  const fallbackUrl = release.edition !== "personal" && isSafeHttpUrl(release.releasePageUrl) ? release.releasePageUrl.trim() : null;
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
  if (!release || !matchesDownloadSite(release)) return null;
  const version = release.version?.trim() || "0.5.0";
  const releasePageUrl = isSafeHttpUrl(release.releasePageUrl)
    ? release.releasePageUrl.trim()
    : null;
  const winAsset = release.platforms?.["win32-x64"];
  const macAsset = release.platforms?.["darwin-arm64"];
  const macX64Asset = release.platforms?.["darwin-x64"];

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

  const macosX64 = macX64Asset
    ? resolvePlatformAsset({
        release,
        asset: macX64Asset,
        platform: "darwin-x64",
        label: "macOS",
        archLabel: "Intel (x64)",
        defaultFileName: `Clarvy-${version}-x64.dmg`,
        requireConfiguredFlag: false,
      })
    : null;

  return {
    version,
    releasePageUrl,
    windows,
    macos,
    macosX64,
  };
}

export function resolveVisitorDownloads(
  release: DesktopReleaseLatest | null,
  opts?: { visitorOs?: VisitorOs; macArch?: DesktopArch | null },
): ResolvedVisitorDownloads {
  const downloads = resolvePlatformDownloads(release);
  if (!downloads) {
    return { primary: null, secondaryMac: null, others: [] };
  }
  const visitorOs = opts?.visitorOs ?? "other";
  const macArch = opts?.macArch ?? null;
  const arm64 = downloads.macos;
  const x64 = downloads.macosX64;

  if (visitorOs === "darwin" && (arm64 || x64)) {
    let primary: ResolvedPlatformDownload | null = null;
    let secondaryMac: ResolvedPlatformDownload | null = null;
    if (macArch === "x64" && x64) {
      primary = x64;
      secondaryMac = arm64;
    } else if (macArch === "arm64" && arm64) {
      primary = arm64;
      secondaryMac = x64;
    } else if (arm64 && x64) {
      if (!arm64.isDirect && x64.isDirect) {
        primary = x64;
        secondaryMac = arm64;
      } else {
        primary = arm64;
        secondaryMac = x64;
      }
    } else {
      primary = arm64 ?? x64;
    }
    return {
      primary,
      secondaryMac,
      others: downloads.windows ? [downloads.windows] : [],
    };
  }

  if (visitorOs === "linux") {
    const others = [downloads.windows, arm64, x64].filter(
      (entry): entry is ResolvedPlatformDownload => Boolean(entry),
    );
    return {
      primary: null,
      secondaryMac: null,
      others,
    };
  }

  const primary = downloads.windows ?? arm64 ?? x64 ?? null;
  const others = [downloads.windows, arm64, x64].filter(
    (entry): entry is ResolvedPlatformDownload => Boolean(entry) && entry !== primary,
  );
  return {
    primary,
    secondaryMac: null,
    others,
  };
}

function isStrictHttpsUrl(value: string | null | undefined): value is string {
  if (typeof value !== "string") return false;
  const trimmed = value.trim();
  if (!trimmed || trimmed !== value || CONTROL_CHAR_RE.test(trimmed)) return false;
  try {
    const parsed = new URL(trimmed);
    return parsed.protocol === "https:" && parsed.username === "" && parsed.password === "";
  } catch {
    // Reject malformed URLs rather than throwing during update capability checks.
    return false;
  }
}

function urlPathnameEndsWith(url: string, suffix: string): boolean {
  try {
    return new URL(url).pathname.endsWith(suffix);
  } catch {
    // Reject malformed URLs safely.
    return false;
  }
}

/**
 * 与桌面主进程 `updateChecker.mjs` 保持完全一致的应用内更新资格判定：
 * 自定义/非官方生产实例 (`externalOnly`) 或当前平台缺少带 SHA-256 校验的安装包时，
 * 不展示会报错的「应用内下载更新」，改为平滑引导至官方 Release 页面。
 */
export function resolveDesktopUpdateCapability(opts: {
  env: Pick<ClientEnvironment, "desktopPlatform" | "desktopArch" | "desktopVersion">;
  release: DesktopReleaseLatest | null;
  origin?: string | null;
  shellHint?: DesktopShellUpdateHint | null;
}): DesktopUpdateCapability {
  const { env, release, shellHint } = opts;
  const latestVersion = release && matchesDownloadSite(release) ? release.version?.trim().replace(/^[vV]/, "") || null : null;
  const hasNewVersion = Boolean(
    latestVersion && isNewerDesktopVersion(env.desktopVersion, latestVersion),
  );
  const releasePageUrl = isStrictHttpsUrl(shellHint?.releasePageUrl)
    ? shellHint.releasePageUrl.trim()
    : isStrictHttpsUrl(release?.releasePageUrl)
      ? release.releasePageUrl.trim()
      : null;

  const normalizedOrigin = typeof opts.origin === "string" ? opts.origin.trim().replace(/\/+$/, "") : "";
  const externalOnly =
    typeof shellHint?.externalOnly === "boolean"
      ? shellHint.externalOnly
      : Boolean(normalizedOrigin && normalizedOrigin !== OFFICIAL_DESKTOP_UPDATE_ORIGIN);

  let hasVerifiedInstaller = false;
  if (hasNewVersion && latestVersion && env.desktopPlatform && env.desktopArch) {
    const key = `${env.desktopPlatform}-${env.desktopArch}`;
    const expectedFiles: Record<DesktopDownloadPlatformKey, string> = {
      "win32-x64": `Clarvy-Setup-${latestVersion}-x64.exe`,
      "darwin-arm64": `Clarvy-${latestVersion}-arm64.dmg`,
      "darwin-x64": `Clarvy-${latestVersion}-x64.dmg`,
    };
    if (key === "win32-x64" || key === "darwin-arm64" || key === "darwin-x64") {
      const expectedFile = expectedFiles[key];
      const asset = release?.platforms?.[key];
      hasVerifiedInstaller = Boolean(
        asset &&
          asset.fileName === expectedFile &&
          isStrictHttpsUrl(asset.url) &&
          asset.url !== releasePageUrl &&
          urlPathnameEndsWith(asset.url, `/${expectedFile}`) &&
          typeof asset.sha256 === "string" &&
          SHA256_HEX_RE.test(asset.sha256.trim()),
      );
    }
  }

  const canDownloadInApp = !hasNewVersion
    ? false
    : shellHint
      ? shellHint.canDownloadInApp === true && shellHint.externalOnly !== true
      : !externalOnly && hasVerifiedInstaller;

  return {
    hasNewVersion,
    latestVersion,
    canDownloadInApp,
    externalOnly,
    releasePageUrl,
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
