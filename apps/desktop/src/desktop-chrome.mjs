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

export function productBackgroundColor(dark = false) {
  return dark === true ? '#141416' : '#faf9f6'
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
