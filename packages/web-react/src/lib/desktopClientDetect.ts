/**
 * 首屏级桌面壳/客户端环境探测原语（零业务文案与下载解析依赖，OCV5-1569）。
 * 供 main.tsx、registerSW.ts 与 AppShellGate 直接按需引入，避免把 desktopClientEnv 完整下载与错误表拖入首屏闭包。
 */
const DESKTOP_UA_RE = /\b(ClarvyDesktop|OpenClaudeDesktop)\/\d+/i
const DESKTOP_VERSION_RE =
  /\b(?:ClarvyDesktop|OpenClaudeDesktop)\/([0-9]+(?:\.[0-9]+){1,3}(?:-[A-Za-z0-9._-]+)?)/i
const DESKTOP_PLATFORM_RE =
  /\b(?:ClarvyDesktop|OpenClaudeDesktop)\/[^\s]+\s*\(\s*(win32|darwin|linux)\b/i
const DESKTOP_ARCH_RE =
  /\b(?:ClarvyDesktop|OpenClaudeDesktop)\/[^\s]+\s*\(\s*(?:win32|darwin|linux)\s*;\s*(x64|arm64)\b/i
const MOBILE_UA_RE = /\b(?:iPhone|iPad|iPod|Android|Mobile|Windows Phone)\b/i

const SURFACE_ROOT_CLASSES = [
  'oc-surface-desktop',
  'oc-surface-web',
  'oc-desktop-win32',
  'oc-desktop-darwin',
  'oc-desktop-linux',
] as const

/** 桌面壳在文件/文件夹拖入视口时派发的意图事件（轻量常量，避免首屏拖入 desktopClientEnv）。 */
export const DESKTOP_DRAG_INTENT_EVENT = 'clarvy:desktop-drag-intent'

export type ClientSurface = 'desktop' | 'web'
export type DesktopPlatform = 'win32' | 'darwin' | 'linux'
export type DesktopArch = 'x64' | 'arm64'
export type VisitorOs = 'win32' | 'darwin' | 'linux' | 'other'

export interface ClientCapabilities {
  hasLandingPage: boolean
  showDesktopDownloadPromo: boolean
  browserOAuthLogin: boolean
  nativeShellSettings: boolean
  nativeLocalHost: boolean
  canOpenInDesktop: boolean
}

export interface ClientEnvironment {
  surface: ClientSurface
  isDesktopApp: boolean
  desktopPlatform: DesktopPlatform | null
  desktopArch: DesktopArch | null
  desktopVersion: string | null
  visitorOs: VisitorOs
  capabilities: ClientCapabilities
}

export function readUserAgent(userAgent?: string): string {
  if (typeof userAgent === 'string') return userAgent
  if (typeof navigator !== 'undefined' && typeof navigator.userAgent === 'string') {
    return navigator.userAgent
  }
  return ''
}

export function parseDesktopPlatformToken(ua: string): DesktopPlatform | null {
  const match = DESKTOP_PLATFORM_RE.exec(ua)
  const raw = match?.[1]?.toLowerCase()
  if (raw === 'win32' || raw === 'darwin' || raw === 'linux') return raw
  return null
}

export function parseDesktopArchToken(ua: string): DesktopArch | null {
  const match = DESKTOP_ARCH_RE.exec(ua)
  const raw = match?.[1]?.toLowerCase()
  if (raw === 'x64' || raw === 'arm64') return raw
  return null
}

function parseVisitorOs(ua: string, explicitUa: boolean): VisitorOs {
  const explicitDesktopPlatform = parseDesktopPlatformToken(ua)
  if (explicitDesktopPlatform) return explicitDesktopPlatform
  if (MOBILE_UA_RE.test(ua)) return 'other'
  if (/\b(?:Win32|Win64|Windows NT|WOW64|Windows)\b/i.test(ua)) return 'win32'
  if (/\b(?:Macintosh|Mac OS X|MacIntel|Darwin)\b/i.test(ua)) return 'darwin'
  if (/\b(?:Linux|X11)\b/i.test(ua)) return 'linux'
  if (!explicitUa && typeof navigator !== 'undefined' && typeof navigator.platform === 'string') {
    const plat = navigator.platform
    if (/^Win/i.test(plat)) return 'win32'
    if (/^Mac/i.test(plat)) return 'darwin'
    if (/^Linux/i.test(plat)) return 'linux'
  }
  return 'other'
}

/**
 * 检测当前网页是否运行在从简 / OpenClaude Electron 桌面壳内。
 * productView 刻意不注入 preload/IPC，仅依赖标准 User-Agent 识别。
 */
export function isRunningInDesktopApp(userAgent?: string): boolean {
  return DESKTOP_UA_RE.test(readUserAgent(userAgent))
}

export function getClientEnvironment(userAgent?: string): ClientEnvironment {
  const explicitUa = typeof userAgent === 'string'
  const ua = readUserAgent(userAgent)
  const isDesktopApp = DESKTOP_UA_RE.test(ua)
  const surface: ClientSurface = isDesktopApp ? 'desktop' : 'web'
  const versionMatch = DESKTOP_VERSION_RE.exec(ua)
  const desktopVersion = isDesktopApp && versionMatch?.[1] ? versionMatch[1] : null
  const visitorOs = parseVisitorOs(ua, explicitUa)
  const desktopPlatform: DesktopPlatform | null = isDesktopApp
    ? (parseDesktopPlatformToken(ua) ?? (visitorOs !== 'other' ? visitorOs : null))
    : null
  const desktopArch: DesktopArch | null = isDesktopApp ? parseDesktopArchToken(ua) : null
  const isMobile = MOBILE_UA_RE.test(ua)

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
  }
}

export function applyClientEnvRootClasses(
  userAgent?: string,
  root?: HTMLElement | null,
): ClientEnvironment {
  const env = getClientEnvironment(userAgent)
  const target = root ?? (typeof document !== 'undefined' ? document.documentElement : null)
  if (target) {
    target.classList.remove(...SURFACE_ROOT_CLASSES)
    target.classList.add(env.isDesktopApp ? 'oc-surface-desktop' : 'oc-surface-web')
    if (env.isDesktopApp && env.desktopPlatform) {
      target.classList.add(`oc-desktop-${env.desktopPlatform}`)
    }
  }
  return env
}
