import path from 'node:path'

import { resolveUpdateMenuPresentation } from './desktop-menu.mjs'
import { localModeTrayLabel } from './localMode.mjs'

export function shouldHideInsteadOfClose({ isQuitting, closeToTray, smokeTest } = {}) {
  return smokeTest !== true && isQuitting !== true && closeToTray === true
}

/**
 * Hide a window into the tray safely across platforms.
 * On macOS, hiding a native full-screen window directly leaves an empty black Space;
 * exit full-screen first and hide once `leave-full-screen` completes.
 */
export function hideWindowForTray(
  window,
  {
    platform = typeof process !== 'undefined' ? process.platform : '',
    shouldHide = () => true,
  } = {},
) {
  if (!window || window.isDestroyed?.()) return false
  if (
    platform === 'darwin' &&
    typeof window.isFullScreen === 'function' &&
    window.isFullScreen() === true &&
    typeof window.setFullScreen === 'function' &&
    typeof window.once === 'function'
  ) {
    window.once('leave-full-screen', () => {
      if (!window.isDestroyed?.() && shouldHide() !== false) {
        window.hide()
      }
    })
    window.setFullScreen(false)
    return true
  }
  window.hide()
  return true
}

export function resolveTrayIconCandidates({
  moduleDir,
  resourcesPath,
  execPath,
  platform = typeof process !== 'undefined' ? process.platform : '',
} = {}) {
  const candidates = []
  if (typeof moduleDir === 'string' && moduleDir.length > 0) {
    candidates.push(path.join(moduleDir, '../../../packages/web-react/public/icons/icon-512.png'))
  }
  if (typeof resourcesPath === 'string' && resourcesPath.length > 0) {
    candidates.push(path.join(resourcesPath, 'icon-512.png'))
    candidates.push(path.join(resourcesPath, 'extraResources', 'icon-512.png'))
  }
  if (platform !== 'darwin' && typeof moduleDir === 'string' && moduleDir.length > 0) {
    candidates.push(path.join(moduleDir, '../build/icon.ico'))
  }
  if (platform !== 'darwin' && typeof execPath === 'string' && execPath.length > 0) {
    candidates.push(execPath)
  }
  return candidates
}

function resizeTrayPng(image, platform) {
  if (!image || typeof image.resize !== 'function') return image
  const target = platform === 'darwin' ? { width: 18, height: 18 } : { width: 16, height: 16 }
  try {
    const resized = image.resize(target)
    if (resized && resized.isEmpty?.() !== true) {
      if (platform === 'darwin' && typeof resized.setTemplateImage === 'function') {
        resized.setTemplateImage(true)
      }
      return resized
    }
  } catch {
    // Keep the loaded image if resizing is unsupported by a platform or test double.
  }
  if (platform === 'darwin' && typeof image.setTemplateImage === 'function') {
    image.setTemplateImage(true)
  }
  return image
}

export async function loadTrayIcon(
  nativeImage,
  {
    app,
    isPackaged,
    execPath,
    moduleDir,
    resourcesPath,
    platform = typeof process !== 'undefined' ? process.platform : '',
  } = {},
) {
  if (
    platform !== 'darwin' &&
    isPackaged &&
    typeof app?.getFileIcon === 'function' &&
    typeof execPath === 'string'
  ) {
    try {
      const exeIcon = await app.getFileIcon(execPath, { size: 'small' })
      if (exeIcon && exeIcon.isEmpty?.() !== true) return exeIcon
    } catch {
      // Fall through to packaged/dev PNG/ICO candidates.
    }
  }

  for (const candidate of resolveTrayIconCandidates({
    moduleDir,
    resourcesPath,
    execPath,
    platform,
  })) {
    try {
      const image = nativeImage.createFromPath(candidate)
      if (image && image.isEmpty?.() !== true) {
        if (candidate.toLowerCase().endsWith('.png')) {
          return resizeTrayPng(image, platform)
        }
        return image
      }
    } catch {
      // Try the next existing icon resource.
    }
  }
  return nativeImage.createEmpty()
}

export function tunnelStateLabel(state) {
  switch (state) {
    case 'connecting':
      return '本机工作区：连接中'
    case 'registered':
      return '本机工作区：已连接'
    case 'degraded':
      return '本机工作区：连接不稳定'
    case 'offline':
      return '本机工作区：未连接'
    default:
      return null
  }
}

export function buildTrayMenuTemplate({
  windowVisible,
  closeToTray,
  autoLaunch,
  tunnelState,
  localModeEnabled,
  localMode,
  recentWorkspaces,
  update,
  updateDownload,
  onShow,
  onHide,
  onToggleCloseToTray,
  onToggleAutoLaunch,
  onToggleLocalMode,
  onOpenLocalSettings,
  onOpenRecentProject,
  onOpenDownloads,
  onOpenPilot,
  onOpenSettings,
  onCheckUpdates,
  onInstallUpdate,
  onShowAbout,
  onQuit,
} = {}) {
  const updateItem = resolveUpdateMenuPresentation({ update, updateDownload })
  const onUpdateClick = () => {
    if (updateItem.mode === 'install') {
      if (typeof onInstallUpdate === 'function') onInstallUpdate()
      else if (typeof onOpenSettings === 'function') onOpenSettings()
      else onCheckUpdates?.()
      return
    }
    if (updateItem.mode === 'open-settings') {
      if (typeof onOpenSettings === 'function') onOpenSettings()
      else onCheckUpdates?.()
      return
    }
    onCheckUpdates?.()
  }
  const items = [
    {
      label: windowVisible === true ? '隐藏主窗口' : '显示主窗口',
      click: windowVisible === true ? onHide : onShow,
    },
    {
      type: 'checkbox',
      label: '关闭时最小化到托盘',
      checked: closeToTray === true,
      click: (menuItem) => {
        onToggleCloseToTray?.(menuItem?.checked === true)
      },
    },
  ]
  items.push({ type: 'separator' })
  items.push({
    type: 'checkbox',
    label: localModeTrayLabel(localMode, { desired: localModeEnabled === true }),
    checked: localModeEnabled === true,
    click: (menuItem) => {
      onToggleLocalMode?.(menuItem?.checked === true)
    },
  })
  const status = tunnelStateLabel(tunnelState)
  if (status) {
    items.push({ label: status, enabled: false })
  }
  if (onOpenPilot) items.push({ label: '从简 Pilot · 桌面助手', click: onOpenPilot })
  if (onOpenDownloads) items.push({ label: '下载记录', click: onOpenDownloads })
  if (
    Array.isArray(recentWorkspaces) &&
    recentWorkspaces.length > 0 &&
    typeof onOpenRecentProject === 'function'
  ) {
    const recentItems = recentWorkspaces
      .filter((entry) => entry && typeof entry.path === 'string' && entry.path.trim())
      .slice(0, 10)
      .map((entry) => ({
        label: entry.name || entry.path,
        toolTip: entry.path,
        click: () => onOpenRecentProject(entry.path),
      }))
    if (recentItems.length > 0) {
      items.push({
        label: '最近打开的文件夹',
        submenu: recentItems,
      })
    }
  }
  items.push({
    label: '本机工作区设置…',
    click: onOpenLocalSettings,
  })
  items.push(
    { type: 'separator' },
    {
      label: '服务器与设置…',
      click: onOpenSettings,
    },
    {
      type: 'checkbox',
      label: '开机自启',
      checked: autoLaunch === true,
      click: (menuItem) => {
        onToggleAutoLaunch?.(menuItem?.checked === true)
      },
    },
    {
      label: updateItem.label,
      click: onUpdateClick,
    },
    {
      label: '关于从简',
      click: onShowAbout,
    },
  )
  items.push(
    { type: 'separator' },
    {
      label: '退出',
      click: onQuit,
    },
  )
  return items
}

export function createDesktopTray({
  Tray,
  Menu,
  icon,
  tooltip,
  getState,
  onShow,
  onHide,
  onToggleCloseToTray,
  onToggleAutoLaunch,
  onToggleLocalMode,
  onOpenLocalSettings,
  onOpenRecentProject,
  onOpenDownloads,
  onOpenPilot,
  onOpenSettings,
  onCheckUpdates,
  onInstallUpdate,
  onShowAbout,
  onQuit,
} = {}) {
  if (typeof Tray !== 'function' || typeof Menu?.buildFromTemplate !== 'function') {
    throw new TypeError('createDesktopTray requires Tray and Menu.buildFromTemplate')
  }
  const tray = new Tray(icon)
  const rebuild = () => {
    const state = typeof getState === 'function' ? getState() : {}
    tray.setContextMenu(
      Menu.buildFromTemplate(
        buildTrayMenuTemplate({
          windowVisible: state.windowVisible === true,
          closeToTray: state.closeToTray === true,
          autoLaunch: state.autoLaunch === true,
          tunnelState: state.tunnelState,
          localModeEnabled: state.localModeEnabled === true,
          localMode: state.localMode,
          recentWorkspaces: state.recentWorkspaces,
          update: state.update,
          updateDownload: state.updateDownload,
          onShow,
          onHide,
          onToggleCloseToTray: (value) => {
            onToggleCloseToTray?.(value)
            rebuild()
          },
          onToggleAutoLaunch: (value) => {
            onToggleAutoLaunch?.(value)
            rebuild()
          },
          onToggleLocalMode: (value) => {
            onToggleLocalMode?.(value)
            rebuild()
          },
          onOpenLocalSettings,
          onOpenRecentProject,
          onOpenDownloads,
          onOpenPilot,
          onOpenSettings,
          onCheckUpdates,
          onInstallUpdate,
          onShowAbout,
          onQuit,
        }),
      ),
    )
    if (typeof tray.setToolTip === 'function') {
      const status = tunnelStateLabel(state.tunnelState)
      const mode = localModeTrayLabel(state.localMode, { desired: state.localModeEnabled === true })
      const base = typeof tooltip === 'string' ? tooltip : ''
      const bits = [base, mode, status].filter(Boolean)
      const next = bits.join(' · ')
      if (next) tray.setToolTip(next)
    }
  }
  if (typeof tooltip === 'string' && tooltip.length > 0 && typeof tray.setToolTip === 'function') {
    tray.setToolTip(tooltip)
  }
  if (typeof tray.on === 'function') tray.on('click', () => onShow?.())
  rebuild()
  return { tray, rebuild }
}
