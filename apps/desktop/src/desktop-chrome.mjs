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

export const THEME_SURFACE_COLORS = Object.freeze({
  light: '#f8f8f7',
  dark: '#161618',
})

export function productBackgroundColor(dark = false) {
  return dark === true ? THEME_SURFACE_COLORS.dark : THEME_SURFACE_COLORS.light
}

/**
 * Resolve `'dark' | 'light'` from a Chromium `did-change-theme-color` value (hex or rgb()).
 * Returns `null` when the color string is absent or unparseable.
 */
export function resolveThemeModeFromColor(color) {
  if (typeof color !== 'string') return null
  const raw = color.trim().toLowerCase()
  if (!raw) return null
  if (raw === THEME_SURFACE_COLORS.dark || raw === '#141416' || raw === '#1e1e21') return 'dark'
  if (raw === THEME_SURFACE_COLORS.light || raw === '#faf9f6' || raw === '#ffffff') return 'light'
  let r = null
  let g = null
  let b = null
  const hex6 = /^#([0-9a-f]{2})([0-9a-f]{2})([0-9a-f]{2})(?:[0-9a-f]{2})?$/.exec(raw)
  if (hex6) {
    r = Number.parseInt(hex6[1], 16)
    g = Number.parseInt(hex6[2], 16)
    b = Number.parseInt(hex6[3], 16)
  } else {
    const hex3 = /^#([0-9a-f])([0-9a-f])([0-9a-f])$/.exec(raw)
    if (hex3) {
      r = Number.parseInt(hex3[1] + hex3[1], 16)
      g = Number.parseInt(hex3[2] + hex3[2], 16)
      b = Number.parseInt(hex3[3] + hex3[3], 16)
    } else {
      const rgb = /^rgba?\(\s*(\d{1,3})\s*,\s*(\d{1,3})\s*,\s*(\d{1,3})/.exec(raw)
      if (rgb) {
        r = Math.min(255, Number(rgb[1]))
        g = Math.min(255, Number(rgb[2]))
        b = Math.min(255, Number(rgb[3]))
      }
    }
  }
  if (r === null || g === null || b === null) return null
  // Perceived luminance (Rec. 709)
  const luminance = (0.2126 * r + 0.7152 * g + 0.0722 * b) / 255
  return luminance < 0.5 ? 'dark' : 'light'
}

/**
 * Keep the caption in the non-client area. Neither WebContentsView owns its
 * hit testing: dragging, snapping, system menus and traffic lights belong to
 * the window manager, even before either renderer is ready or after a crash.
 */
export function nativeWindowOptions({ bounds, minWidth, minHeight, dark, platform }) {
  return {
    frame: true,
    title: '从简',
    show: false,
    autoHideMenuBar: platform === 'win32',
    backgroundColor: productBackgroundColor(dark === true),
    ...(Number.isFinite(bounds.x) ? { x: bounds.x } : {}),
    ...(Number.isFinite(bounds.y) ? { y: bounds.y } : {}),
    width: bounds.width,
    height: bounds.height,
    minWidth,
    minHeight,
  }
}
