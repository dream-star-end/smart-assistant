import { TOOLBAR_HEIGHT } from './window-layout.mjs'

export const CAPTION_OVERLAY_HEIGHT = TOOLBAR_HEIGHT
export const MAC_TRAFFIC_LIGHT_POSITION = Object.freeze({ x: 14, y: 14 })

function opaqueHex(value, fallback) {
  return typeof value === 'string' && /^#[0-9a-fA-F]{6}$/.test(value) ? value.toLowerCase() : fallback
}

function sanitizeUaToken(value, fallback) {
  if (typeof value !== 'string') return fallback
  const trimmed = value.trim()
  if (trimmed.length === 0 || /[\s();/\\]/.test(trimmed)) return fallback
  return trimmed
}

/**
 * Append the ClarvyDesktop product identity token to Electron's default User-Agent string so
 * web-react can detect desktop surface, version, platform, and architecture without any preload.
 * Example suffix: `ClarvyDesktop/0.5.0 (win32; x64)`.
 */
export function buildDesktopUserAgent(
  baseUserAgent = '',
  {
    appVersion = '0.5.0',
    platform = typeof process !== 'undefined' ? process.platform : 'unknown',
    arch = typeof process !== 'undefined' ? process.arch : 'unknown',
  } = {},
) {
  const base = typeof baseUserAgent === 'string' ? baseUserAgent.trim() : ''
  if (/\bClarvyDesktop\/[^\s]+/.test(base)) return base
  const version = sanitizeUaToken(appVersion, '0.5.0')
  const resolvedPlatform = sanitizeUaToken(platform, 'unknown')
  const resolvedArch = sanitizeUaToken(arch, 'unknown')
  const token = `ClarvyDesktop/${version} (${resolvedPlatform}; ${resolvedArch})`
  return base ? `${base} ${token}` : token
}

export function shouldUseCaptionOverlay({
  platform = typeof process !== 'undefined' ? process.platform : '',
} = {}) {
  return platform === 'win32'
}

export function shouldUseMacTrafficLights({
  platform = typeof process !== 'undefined' ? process.platform : '',
} = {}) {
  return platform === 'darwin'
}

export function captionOverlayColors({ dark = false, forcedColors = false } = {}) {
  if (forcedColors === true) {
    return dark === true
      ? { color: '#000000', symbolColor: '#ffffff' }
      : { color: '#ffffff', symbolColor: '#000000' }
  }
  return dark === true
    ? { color: '#1f2023', symbolColor: '#f3f4f5' }
    : { color: '#ffffff', symbolColor: '#1f2328' }
}

export function captionOverlayOptions(theme = {}) {
  const colors = captionOverlayColors(theme)
  return {
    height: CAPTION_OVERLAY_HEIGHT,
    color: opaqueHex(colors.color, '#ffffff'),
    symbolColor: opaqueHex(colors.symbolColor, '#1f2328'),
  }
}

export function overlayWindowOptions({ platform, theme } = {}) {
  if (shouldUseCaptionOverlay({ platform })) {
    return {
      overlayActive: true,
      windowOptions: {
        titleBarStyle: 'hidden',
        titleBarOverlay: captionOverlayOptions(theme),
      },
    }
  }
  if (shouldUseMacTrafficLights({ platform })) {
    return {
      overlayActive: false,
      windowOptions: {
        titleBarStyle: 'hiddenInset',
        trafficLightPosition: { ...MAC_TRAFFIC_LIGHT_POSITION },
      },
    }
  }
  return { overlayActive: false, windowOptions: {} }
}

export function hasCaptionOverlayKeys(options = {}) {
  return (
    Object.hasOwn(options, 'titleBarStyle') ||
    Object.hasOwn(options, 'titleBarOverlay') ||
    Object.hasOwn(options, 'trafficLightPosition')
  )
}

/**
 * Create a BaseWindow with Window Controls Overlay on Windows, `hiddenInset` traffic lights on
 * macOS, or a standard frame on Linux. Custom titlebar construction is atomic: a failed chrome
 * option path falls back cleanly to a standard frame without leaving a hidden unmanageable window.
 */
export function createWindowWithCaptionFallback({
  platform,
  theme,
  extraOptions = {},
  createWindow,
} = {}) {
  if (typeof createWindow !== 'function') {
    throw new TypeError('createWindowWithCaptionFallback requires createWindow')
  }

  const requested = overlayWindowOptions({ platform, theme })
  const baseOptions = { ...extraOptions }
  if (hasCaptionOverlayKeys(baseOptions)) {
    throw new TypeError('extraOptions must not include titleBarStyle or titleBarOverlay')
  }

  const hasCustomChrome = Object.keys(requested.windowOptions).length > 0
  if (!hasCustomChrome) {
    return { window: createWindow(baseOptions), overlayActive: false }
  }

  try {
    const window = createWindow({ ...baseOptions, ...requested.windowOptions })
    return { window, overlayActive: requested.overlayActive === true }
  } catch {
    const window = createWindow(baseOptions)
    return { window, overlayActive: false }
  }
}

export function applyCaptionOverlay(window, { overlayActive, nativeTheme } = {}) {
  if (overlayActive !== true || typeof window?.setTitleBarOverlay !== 'function') return false
  const dark = nativeTheme?.shouldUseDarkColors === true
  const forcedColors =
    nativeTheme?.inForcedColorsMode === true || nativeTheme?.shouldUseHighContrastColors === true
  try {
    window.setTitleBarOverlay(captionOverlayOptions({ dark, forcedColors }))
    return true
  } catch {
    return false
  }
}
