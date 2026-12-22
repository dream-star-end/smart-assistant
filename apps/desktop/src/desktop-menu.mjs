export const DESKTOP_COMMANDS = Object.freeze([
  Object.freeze({
    id: 'back',
    label: '后退',
    accelerator: 'Alt+Left',
    actionName: 'back',
    group: 'go',
    enableKey: 'canGoBack',
  }),
  Object.freeze({
    id: 'forward',
    label: '前进',
    accelerator: 'Alt+Right',
    actionName: 'forward',
    group: 'go',
    enableKey: 'canGoForward',
  }),
  Object.freeze({
    id: 'reload',
    label: '重新加载',
    accelerator: 'CmdOrCtrl+R',
    actionName: 'reload',
    group: 'go',
  }),
  Object.freeze({
    id: 'home',
    label: '主页',
    actionName: 'home',
    group: 'go',
  }),
  Object.freeze({
    id: 'zoom-in',
    label: '放大',
    accelerator: 'CmdOrCtrl+Plus',
    actionName: 'zoomIn',
    group: 'view',
  }),
  Object.freeze({
    id: 'zoom-out',
    label: '缩小',
    accelerator: 'CmdOrCtrl+-',
    actionName: 'zoomOut',
    group: 'view',
  }),
  Object.freeze({
    id: 'zoom-reset',
    label: '重置缩放',
    accelerator: 'CmdOrCtrl+0',
    actionName: 'zoomReset',
    group: 'view',
  }),
  Object.freeze({
    id: 'open-downloads',
    label: '下载记录',
    accelerator: 'CmdOrCtrl+J',
    actionName: 'openDownloads',
    group: 'file',
  }),
  Object.freeze({
    id: 'open-downloads-folder',
    label: '打开下载文件夹',
    actionName: 'openDownloadsFolder',
    group: 'file',
  }),
])

const DESKTOP_EXTRA_ACTION_NAMES = [
  'remoteAccess',
  'openLocalSettings',
  'openMainSettings',
  'openDesktopSettings',
  'openSettings',
  'toggleAutoLaunch',
  'checkUpdates',
  'installUpdate',
  'showAbout',
]

function formatVersionTag(version) {
  if (typeof version !== 'string' || version.trim().length === 0) return ''
  return `v${version.trim().replace(/^v/i, '')}`
}

export function resolveUpdateMenuPresentation({ update = null, updateDownload = null } = {}) {
  const status = updateDownload?.status
  if (status === 'ready' && updateDownload.verified !== false) {
    const ver = formatVersionTag(updateDownload.targetVersion || update?.latestVersion)
    const suffix = ver ? ` (${ver})` : ''
    const label =
      updateDownload.platformAction === 'install-and-relaunch'
        ? `重启并更新${suffix}`
        : `打开更新安装包${suffix}`
    return { label, mode: 'install' }
  }
  if (status === 'installing') {
    return { label: '正在启动安装程序…', mode: 'open-settings' }
  }
  if (status === 'downloading') {
    const progress =
      typeof updateDownload.percent === 'number' && Number.isFinite(updateDownload.percent)
        ? ` ${Math.max(0, Math.min(100, Math.round(updateDownload.percent)))}%`
        : '…'
    return { label: `正在下载更新${progress}`, mode: 'open-settings' }
  }
  if (status === 'verifying') {
    return { label: '正在校验更新…', mode: 'open-settings' }
  }
  if (update?.updateAvailable === true) {
    if (update.newerRelease === false) return { label: '查看更新要求…', mode: 'open-settings' }
    const ver = formatVersionTag(update.latestVersion)
    return { label: ver ? `发现新版本 ${ver}…` : '发现新版本…', mode: 'open-settings' }
  }
  return { label: '检查更新', mode: 'check' }
}

function omitAccelerators(platform) {
  return platform === 'darwin'
}

function hasDesktopExtraActions(options = {}) {
  if (options.includeDesktopExtras === true) return true
  const actions = options.actions || {}
  return DESKTOP_EXTRA_ACTION_NAMES.some((name) => typeof actions[name] === 'function')
}

function buildDesktopExtraMenuItems({
  actions = {},
  settings = {},
  update = null,
  updateDownload = null,
  omitAbout = false,
  omitSettings = false,
} = {}) {
  const updateItem = resolveUpdateMenuPresentation({ update, updateDownload })
  const triggerMainSettings = () => {
    if (typeof actions.openMainSettings === 'function') actions.openMainSettings()
    else if (typeof actions.openSettings === 'function') actions.openSettings()
  }
  const triggerDesktopSettings = () => {
    if (typeof actions.openDesktopSettings === 'function') actions.openDesktopSettings()
    else if (typeof actions.openSettings === 'function') actions.openSettings()
  }
  return [
    ...(typeof actions.remoteAccess === 'function' ? [{
      id: 'remote-access', label: '跨设备访问…', click: actions.remoteAccess,
    }] : []),
    ...(omitSettings ? [] : [{
      id: 'open-settings',
      label: '设置…',
      accelerator: 'CmdOrCtrl+,',
      registerAccelerator: false,
      click: triggerMainSettings,
    }]),
    {
      id: 'open-local-settings',
      label: '我的电脑设置…',
      click: () => {
        if (typeof actions.openLocalSettings === 'function') actions.openLocalSettings()
      },
    },
    {
      id: 'open-desktop-settings',
      label: '桌面端设置…',
      click: triggerDesktopSettings,
    },
    {
      id: 'toggle-auto-launch',
      type: 'checkbox',
      label: '开机自启',
      checked: settings.autoLaunch === true,
      click: (menuItem) => {
        if (typeof actions.toggleAutoLaunch === 'function') {
          actions.toggleAutoLaunch(menuItem?.checked === true)
        }
      },
    },
    { type: 'separator' },
    {
      id: 'check-updates',
      label: updateItem.label,
      click: () => {
        if (updateItem.mode === 'install') {
          if (typeof actions.installUpdate === 'function') actions.installUpdate()
          else if (typeof actions.openDesktopSettings === 'function') actions.openDesktopSettings()
          else if (typeof actions.openSettings === 'function') actions.openSettings()
          else if (typeof actions.checkUpdates === 'function') actions.checkUpdates()
          return
        }
        if (updateItem.mode === 'open-settings') {
          if (typeof actions.openDesktopSettings === 'function') actions.openDesktopSettings()
          else if (typeof actions.openSettings === 'function') actions.openSettings()
          else if (typeof actions.checkUpdates === 'function') actions.checkUpdates()
          return
        }
        if (typeof actions.checkUpdates === 'function') actions.checkUpdates()
      },
    },
    ...(omitAbout ? [] : [{
      id: 'show-about',
      label: '关于从简',
      click: () => {
        if (typeof actions.showAbout === 'function') actions.showAbout()
      },
    }]),
  ]
}

export function buildCommandMenuItem(
  command,
  { platform = typeof process !== 'undefined' ? process.platform : '', actions = {}, navigation = {} } = {},
) {
  if (!command || typeof command.id !== 'string') {
    throw new TypeError('buildCommandMenuItem requires a command descriptor')
  }

  const item = {
    id: command.id,
    label: command.label,
    click: () => {
      const action = actions[command.actionName]
      if (typeof action === 'function') action()
    },
  }

  if (command.enableKey) item.enabled = navigation[command.enableKey] === true
  if ((!omitAccelerators(platform) || command.id === 'open-downloads') && command.accelerator) {
    item.accelerator = command.accelerator
    item.registerAccelerator = false
  }
  return item
}

function commandsInGroup(group) {
  return DESKTOP_COMMANDS.filter((command) => command.group === group)
}

function buildRecentWorkspacesSubmenu(recentWorkspaces, openRecentProject) {
  if (!Array.isArray(recentWorkspaces) || recentWorkspaces.length === 0 || typeof openRecentProject !== 'function') {
    return null
  }
  const items = recentWorkspaces
    .filter((item) => item && typeof item.path === 'string' && item.path.trim())
    .slice(0, 10)
    .map((item) => ({
      label: item.name || item.path,
      sublabel: item.path,
      toolTip: item.path,
      click: () => openRecentProject(item.path),
    }))
  if (items.length === 0) return null
  return {
    id: 'recent-projects',
    label: '最近打开的文件夹',
    submenu: items,
  }
}

function buildFileMenuItems(options) {
  const items = commandsInGroup('file').map((command) => buildCommandMenuItem(command, options))
  if (typeof options.actions?.openPilot === 'function') {
    items.unshift({
      id: 'open-pilot', label: '从简桌面助手', click: options.actions.openPilot,
      ...(options.actions.pilotShortcut ? { accelerator: 'CmdOrCtrl+Shift+Space', registerAccelerator: false } : {}),
    })
  }
  const openProject = options.actions?.openProject
  if (typeof openProject === 'function') {
    items.push({
      id: 'open-project',
      label: '打开项目文件夹…',
      accelerator: 'CmdOrCtrl+O',
      // Only the product view handles this shortcut, never a modal or an IME.
      registerAccelerator: false,
      click: openProject,
    })
  }
  const recentMenu = buildRecentWorkspacesSubmenu(
    options.recentWorkspaces,
    options.actions?.openRecentProject,
  )
  if (recentMenu) {
    items.push(recentMenu)
  }
  return items
}

export function buildMoreMenuTemplate(options = {}) {
  const go = commandsInGroup('go').map((command) => buildCommandMenuItem(command, options))
  const view = commandsInGroup('view').map((command) => buildCommandMenuItem(command, options))
  const file = buildFileMenuItems(options)
  const base = [...go, { type: 'separator' }, ...view, { type: 'separator' }, ...file]
  if (!hasDesktopExtraActions(options)) return base
  return [...base, { type: 'separator' }, ...buildDesktopExtraMenuItems(options)]
}

function buildMacAppMenu(options = {}) {
  const actions = options.actions || {}
  const aboutItem =
    typeof actions.showAbout === 'function'
      ? {
          id: 'app-about',
          label: '关于从简',
          click: () => actions.showAbout(),
        }
      : { id: 'app-about', label: '关于从简', role: 'about' }
  const settingsItems = hasDesktopExtraActions(options)
    ? [
        { type: 'separator' },
        {
          id: 'app-settings',
          label: '设置…',
          accelerator: 'CmdOrCtrl+,',
          registerAccelerator: false,
          click: () => {
            if (typeof actions.openMainSettings === 'function') actions.openMainSettings()
            else if (typeof actions.openSettings === 'function') actions.openSettings()
          },
        },
      ]
    : []
  return {
    label: '从简',
    submenu: [
      aboutItem,
      ...settingsItems,
      { type: 'separator' },
      { id: 'app-hide', label: '隐藏从简', role: 'hide' },
      { id: 'app-hide-others', label: '隐藏其他', role: 'hideOthers' },
      { id: 'app-unhide', label: '全部显示', role: 'unhide' },
      { type: 'separator' },
      { id: 'app-quit', label: '退出从简', role: 'quit' },
    ],
  }
}

function buildEditMenu(platform) {
  return {
    label: '编辑',
    submenu: [
      { id: 'edit-undo', label: '撤销', role: 'undo' },
      { id: 'edit-redo', label: '重做', role: 'redo' },
      { type: 'separator' },
      { id: 'edit-cut', label: '剪切', role: 'cut' },
      { id: 'edit-copy', label: '复制', role: 'copy' },
      { id: 'edit-paste', label: '粘贴', role: 'paste' },
      ...(platform === 'darwin'
        ? [{ id: 'edit-paste-and-match-style', label: '粘贴并匹配样式', role: 'pasteAndMatchStyle' }]
        : []),
      { id: 'edit-delete', label: '删除', role: 'delete' },
      { id: 'edit-select-all', label: '全选', role: 'selectAll' },
    ],
  }
}

function buildMacWindowMenu() {
  return {
    label: '窗口',
    role: 'windowMenu',
    submenu: [
      { id: 'window-minimize', label: '最小化', role: 'minimize' },
      { id: 'window-zoom', label: '缩放', role: 'zoom' },
      { type: 'separator' },
      { id: 'window-front', label: '前置全部窗口', role: 'front' },
      { type: 'separator' },
      { id: 'window-close', label: '关闭窗口', role: 'close' },
    ],
  }
}

export function buildApplicationMenuTemplate(options = {}) {
  const platform =
    typeof options.platform === 'string'
      ? options.platform
      : typeof process !== 'undefined'
        ? process.platform
        : ''
  const viewSubmenu = [
    ...commandsInGroup('go').map((command) => buildCommandMenuItem(command, options)),
    { type: 'separator' },
    ...commandsInGroup('view').map((command) => buildCommandMenuItem(command, options)),
  ]
  const base = [
    {
      label: '文件',
      submenu: buildFileMenuItems(options),
    },
    buildEditMenu(platform),
    {
      label: '查看',
      submenu: viewSubmenu,
    },
  ]
  const macPrefix = platform === 'darwin' ? [buildMacAppMenu(options)] : []
  const macWindowSuffix = platform === 'darwin' ? [buildMacWindowMenu()] : []
  if (!hasDesktopExtraActions(options)) return [...macPrefix, ...base, ...macWindowSuffix]
  return [
    ...macPrefix,
    ...base,
    ...macWindowSuffix,
    {
      label: '设置',
      submenu: buildDesktopExtraMenuItems({
        ...options,
        omitAbout: platform === 'darwin',
        omitSettings: platform === 'darwin',
      }),
    },
  ]
}

export function applyNavigationEnabled(menu, navigation = {}) {
  if (!menu || typeof menu.getMenuItemById !== 'function') return false
  for (const command of DESKTOP_COMMANDS) {
    if (!command.enableKey) continue
    const item = menu.getMenuItemById(command.id)
    if (item) item.enabled = navigation[command.enableKey] === true
  }
  return true
}
