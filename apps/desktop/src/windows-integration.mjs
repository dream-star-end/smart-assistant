import { productBackgroundColor } from './desktop-chrome.mjs'

// Electron supports system background materials on Windows 11 22H2 (build 22621) and newer.
const WINDOWS_11_MICA_MIN_BUILD = 22_621

export const DOWNLOAD_PROGRESS_THROTTLE_MS = 150

export function createDownloadProgressThrottle(
  onFlush,
  {
    intervalMs = DOWNLOAD_PROGRESS_THROTTLE_MS,
    now = Date.now,
    setTimeoutImpl = setTimeout,
    clearTimeoutImpl = clearTimeout,
  } = {},
) {
  if (typeof onFlush !== 'function') {
    throw new TypeError('createDownloadProgressThrottle requires an onFlush callback')
  }
  const safeInterval = Number.isFinite(intervalMs) && intervalMs > 0 ? intervalMs : DOWNLOAD_PROGRESS_THROTTLE_MS
  let timer = null
  let pending = false
  let lastFlushedAt = -Infinity

  function clearTimer() {
    if (timer !== null) {
      clearTimeoutImpl(timer)
      timer = null
    }
  }

  function flush() {
    clearTimer()
    pending = false
    lastFlushedAt = now()
    onFlush()
  }

  function schedule() {
    pending = true
    if (timer !== null) return
    const elapsed = now() - lastFlushedAt
    if (elapsed >= safeInterval) {
      flush()
      return
    }
    const waitMs = Math.max(1, safeInterval - elapsed)
    timer = setTimeoutImpl(() => {
      timer = null
      if (!pending) return
      pending = false
      lastFlushedAt = now()
      onFlush()
    }, waitMs)
    if (typeof timer?.unref === 'function') timer.unref()
  }

  function cancel() {
    clearTimer()
    pending = false
  }

  function hasPending() {
    return pending || timer !== null
  }

  return { schedule, flush, cancel, hasPending }
}

export function parseLaunchIntent(argv) {
  if (!Array.isArray(argv)) return null
  return argv.some((argument) => argument === '--home') ? { type: 'home' } : null
}

export function buildJumpList({ executablePath, iconPath = executablePath } = {}) {
  if (typeof executablePath !== 'string' || executablePath.length === 0) {
    throw new TypeError('buildJumpList requires executablePath')
  }
  const safeIconPath =
    typeof iconPath === 'string' && iconPath.length > 0 ? iconPath : executablePath
  return [
    {
      type: 'tasks',
      items: [
        {
          type: 'task',
          program: executablePath,
          args: '--home',
          iconPath: safeIconPath,
          iconIndex: 0,
          title: '打开主页',
          description: '打开从简主页',
        },
      ],
    },
  ]
}

export function installJumpList({ app, executablePath, iconPath } = {}) {
  if (!app || typeof app.setJumpList !== 'function') return false
  try {
    const resolvedExecutable =
      executablePath ||
      app.getPath?.('exe') ||
      (typeof process !== 'undefined' ? process.execPath : '')
    const result = app.setJumpList(
      buildJumpList({
        executablePath: resolvedExecutable,
        iconPath: iconPath || resolvedExecutable,
      }),
    )
    return result === 'ok'
  } catch {
    return false
  }
}

function windowsBuildNumber(systemVersion) {
  if (typeof systemVersion !== 'string') return 0
  const components = systemVersion.match(/\d+/g)?.map(Number) ?? []
  if (components.length >= 3) return components[2]
  if (components.length === 1) return components[0]
  return 0
}

export function shouldUseMica({
  platform = typeof process !== 'undefined' ? process.platform : '',
  systemVersion = '',
  forcedColors = false,
  transparencyEnabled = true,
  reduceTransparency = false,
  micaSupported = true,
} = {}) {
  return (
    platform === 'win32' &&
    windowsBuildNumber(systemVersion) >= WINDOWS_11_MICA_MIN_BUILD &&
    forcedColors !== true &&
    transparencyEnabled !== false &&
    reduceTransparency !== true &&
    micaSupported === true
  )
}

export function applyWindowsAppearance({
  window,
  nativeTheme,
  platform = typeof process !== 'undefined' ? process.platform : '',
  systemVersion = '',
  transparencyEnabled = true,
  reduceTransparency = false,
} = {}) {
  const dark = nativeTheme?.shouldUseDarkColors === true
  const forcedColors =
    nativeTheme?.inForcedColorsMode === true || nativeTheme?.shouldUseHighContrastColors === true
  const opaqueColor = forcedColors ? (dark ? '#000000' : '#ffffff') : productBackgroundColor(dark)
  const micaSupported = typeof window?.setBackgroundMaterial === 'function'
  const wantsMica = shouldUseMica({
    platform,
    systemVersion,
    forcedColors,
    transparencyEnabled,
    reduceTransparency,
    micaSupported,
  })

  if (wantsMica) {
    try {
      window.setBackgroundMaterial('mica')
      window.setBackgroundColor?.('#00000000')
      return { usedMica: true, material: 'mica', backgroundColor: '#00000000' }
    } catch {
      // Fall through to the opaque Windows 10/high-contrast-safe surface.
    }
  }

  try {
    window?.setBackgroundMaterial?.('none')
  } catch {
    // An unavailable material API must not prevent the opaque fallback.
  }
  try {
    window?.setBackgroundColor?.(opaqueColor)
  } catch {
    // Appearance is best effort; callers can still create and show the window.
  }
  return { usedMica: false, material: 'none', backgroundColor: opaqueColor }
}

function run(actions, name) {
  const action = actions?.[name]
  if (typeof action !== 'function') return false
  action()
  return true
}

export function handleDesktopShortcut(input, actions = {}, platform = process.platform) {
  if (!input || input.type !== 'keyDown') return false
  const key = typeof input.key === 'string' ? input.key : ''
  const lowerKey = key.toLowerCase()
  const lowerKeyCode = String(input.keyCode ?? '').toLowerCase()
  if (
    input.isComposing === true ||
    ['229', 'process', 'processkey', 'dead', 'unidentified'].includes(lowerKey) ||
    ['229', 'process', 'processkey', 'dead', 'unidentified'].includes(lowerKeyCode)
  ) {
    return false
  }

  const control = input.control === true
  const alt = input.alt === true
  const shift = input.shift === true
  const meta = input.meta === true

  if (!alt && !meta && lowerKey === 'f5') {
    if (!control && !shift) return run(actions, 'reload')
    if ((platform !== 'darwin' && control) || shift) return run(actions, 'reloadIgnoringCache')
    return false
  }
  if (platform !== 'darwin' && alt && !control && !shift && !meta) {
    if (lowerKey === 'arrowleft') return run(actions, 'back')
    if (lowerKey === 'arrowright') return run(actions, 'forward')
    return false
  }
  const primary = platform === 'darwin' ? meta && !control : control && !meta
  if (!alt && !shift && primary) {
    if (platform === 'darwin') {
      if (key === '[') return run(actions, 'back')
      if (key === ']') return run(actions, 'forward')
    }
    if (lowerKey === 'j') return run(actions, 'openDownloads')
    if (lowerKey === 'o' && !input.isAutoRepeat) return run(actions, 'openProject')
    if (key === ',') return run(actions, 'openMainSettings') || run(actions, 'openSettings')
  }
  if (alt || !primary) return false
  if (lowerKey === 'r' && !shift) return run(actions, 'reload')
  if (lowerKey === 'r' && shift) return run(actions, 'reloadIgnoringCache')
  if (key === '+' || key === '=' || lowerKey === 'add') return run(actions, 'zoomIn')
  if (key === '-' || lowerKey === 'subtract') return run(actions, 'zoomOut')
  if (key === '0' || lowerKey === 'numpad0') return run(actions, 'zoomReset')
  return false
}
