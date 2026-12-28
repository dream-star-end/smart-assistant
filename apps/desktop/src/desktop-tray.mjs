import path from 'node:path'

import { resolveUpdateMenuPresentation } from './desktop-menu.mjs'
import { localModeTrayLabel } from './localMode.mjs'

export function shouldHideInsteadOfClose({
  isQuitting,
  closeToTray,
  closeToTrayExplicit,
  remoteAccess,
  localBridgeActive,
  smokeTest,
} = {}) {
  if (smokeTest === true || isQuitting === true) return false
  if (closeToTray === true) return true
  if (closeToTrayExplicit === true) return false
  return remoteAccess === true || localBridgeActive === true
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
      return '我的电脑：正在连接'
    case 'registered':
      return '我的电脑：已连接'
    case 'degraded':
      return '我的电脑：连接异常'
    case 'offline':
      return '我的电脑：未开启'
    default:
      return null
  }
}

function resolveMyComputerTrayLabel({ localMode, localModeEnabled, tunnelState, executionReady, localPhase } = {}) {
  if (localPhase === 'folder') return '我的电脑：待选择文件夹'
  if (localPhase === 'failed' || localMode === 'fallback' || tunnelState === 'degraded') {
    return '我的电脑：连接异常'
  }
  return localModeTrayLabel(localMode, { desired: localModeEnabled === true, executionReady })
}

export function buildTrayMenuTemplate({
  windowVisible,
  recentWorkspaces,
  update,
  updateDownload,
  onShow,
  onHide,
  onOpenRecentProject,
  onOpenPilot,
  onStopComputer,
  onOpenSettings,
  onCheckUpdates,
  onInstallUpdate,
  onShowAbout,
  onQuit,
} = {}) {
  const updateItem = resolveUpdateMenuPresentation({ update, updateDownload })
  const onUpdateClick = () => {
    if (updateItem.mode === 'install' && typeof onInstallUpdate === 'function') onInstallUpdate()
    else onCheckUpdates?.()
  }
  const items = [
    {
      label: windowVisible === true ? '隐藏从简' : '显示从简',
      click: windowVisible === true ? onHide : onShow,
    },
  ]
  if (onOpenPilot) items.push({ label: '从简桌面助手', click: onOpenPilot })
  if (onStopComputer) items.push({ label: '停止操作电脑', click: onStopComputer })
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
  if (items.length > 1) items.splice(1, 0, { type: 'separator' })
  items.push(
    { type: 'separator' },
    {
      label: '设置…',
      click: onOpenSettings,
    },
    updateItem.mode !== 'check'
      ? {
          label: updateItem.label,
          click: onUpdateClick,
        }
      : {
          label: '关于从简',
          click: onShowAbout,
        },
    { type: 'separator' },
    {
      label: '退出从简',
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
  onOpenRecentProject,
  onOpenPilot,
  onStopComputer,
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
          recentWorkspaces: state.recentWorkspaces,
          update: state.update,
          updateDownload: state.updateDownload,
          onShow,
          onHide,
          onOpenRecentProject,
          onOpenPilot,
          onStopComputer: state.computerActive ? onStopComputer : undefined,
          onOpenSettings,
          onCheckUpdates,
          onInstallUpdate,
          onShowAbout,
          onQuit,
        }),
      ),
    )
    if (typeof tray.setToolTip === 'function') {
      const mode = resolveMyComputerTrayLabel({
        executionReady: state.executionReady,
        localPhase: state.localPhase,
        localMode: state.localMode,
        localModeEnabled: state.localModeEnabled === true,
        tunnelState: state.tunnelState,
      })
      const base = typeof tooltip === 'string' ? tooltip : ''
      const remoteHint = state.remoteAccess === true && state.executionReady === true ? '跨设备访问在线' : ''
      const bits = [base, mode, remoteHint].filter(Boolean)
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
