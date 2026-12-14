import { attachWcoGeometryListeners, isPositiveTitlebarGeometry } from './wco-geometry.mjs'

const fixtureName = document.documentElement.dataset.auroraFixture

if (fixtureName === 'smoke-product') {
  initializeSmokeProduct()
} else {
  initializeShell()
}

function initializeSmokeProduct() {
  const probes = [
    ['probe-process', typeof globalThis.process === 'undefined'],
    ['probe-require', typeof globalThis.require === 'undefined'],
    ['probe-bridge', typeof globalThis.auroraDesktop === 'undefined'],
  ]
  for (const [id, safe] of probes) {
    const output = document.getElementById(id)
    if (!output) continue
    output.dataset.safe = String(safe)
    output.value = safe ? '不可用（已隔离）' : '意外可用'
    output.textContent = output.value
  }

  const routeOutput = document.getElementById('fixture-route')
  const reloadOutput = document.getElementById('fixture-reload-count')
  const pushButton = document.getElementById('fixture-push-route')
  const reloadKey = 'aurora-smoke-product-reloads'
  const routeUrl = 'app://aurora-shell/smoke-product-route.html'
  const nextReloadCount =
    Math.max(0, Number.parseInt(sessionStorage.getItem(reloadKey) || '0', 10)) + 1
  sessionStorage.setItem(reloadKey, String(nextReloadCount))
  reloadOutput.textContent = String(nextReloadCount)

  function currentRoute() {
    return location.pathname === '/smoke-product-route.html' ? 1 : 0
  }

  function renderRoute() {
    routeOutput.textContent = String(currentRoute())
  }

  pushButton.addEventListener('click', () => {
    location.assign(routeUrl)
  })
  renderRoute()
  document.documentElement.dataset.smokeReady = 'true'
}

function initializeShell() {
  const bridge = globalThis.auroraDesktop
  const elements = {
    commandSurface: document.querySelector('.command-surface'),
    connectionLabel: document.getElementById('connection-label'),
    connectionStatus: document.getElementById('connection-status'),
    downloadsBadge: document.getElementById('downloads-badge'),
    downloadsButton: document.getElementById('downloads-button'),
    downloadsClose: document.getElementById('downloads-close'),
    downloadsDialog: document.getElementById('downloads-dialog'),
    downloadsEmpty: document.getElementById('downloads-empty'),
    downloadsLayer: document.getElementById('downloads-layer'),
    downloadsList: document.getElementById('downloads-list'),
    downloadsScrim: document.getElementById('downloads-scrim'),
    loadingTrack: document.getElementById('loading-track'),
    moreMenuButton: document.getElementById('more-menu-button'),
    offlineMessage: document.getElementById('offline-message'),
    offlineNetwork: document.getElementById('offline-network'),
    offlineRetry: document.getElementById('offline-retry'),
    offlineSettings: document.getElementById('offline-settings'),
    offlineTitle: document.getElementById('offline-title'),
    offlineWorkspace: document.getElementById('offline-workspace'),
    openDownloadsFolder: document.getElementById('open-downloads-folder'),
    workspaceTitle: document.getElementById('workspace-title'),
    updatePill: document.getElementById('update-pill'),
    updatePillLabel: document.getElementById('update-pill-label'),
    settingsButton: document.getElementById('settings-button'),
    settingsProfileDot: document.getElementById('settings-profile-dot'),
    settingsProfileLabel: document.getElementById('settings-profile-label'),
    settingsLayer: document.getElementById('settings-layer'),
    settingsScrim: document.getElementById('settings-scrim'),
    settingsDialog: document.getElementById('settings-dialog'),
    settingsClose: document.getElementById('settings-close'),
    activeEnvBadge: document.getElementById('active-env-badge'),
    profilesList: document.getElementById('profiles-list'),
    addProfileForm: document.getElementById('add-profile-form'),
    profileOriginInput: document.getElementById('profile-origin-input'),
    profileNameInput: document.getElementById('profile-name-input'),
    addProfileSubmit: document.getElementById('add-profile-submit'),
    profileFeedback: document.getElementById('profile-feedback'),
    nativeOAuthBrowser: document.getElementById('native-oauth-browser'),
    nativeOAuthLinuxdo: document.getElementById('native-oauth-linuxdo'),
    nativeOAuthGithub: document.getElementById('native-oauth-github'),
    oauthFeedback: document.getElementById('oauth-feedback'),
    settingAutoLaunch: document.getElementById('setting-auto-launch'),
    settingCloseToTray: document.getElementById('setting-close-to-tray'),
    openLocalSettingsBtn: document.getElementById('open-local-settings-btn'),
    appVersionLabel: document.getElementById('app-version-label'),
    updateStatusText: document.getElementById('update-status-text'),
    updateShaText: document.getElementById('update-sha-text'),
    checkUpdateBtn: document.getElementById('check-update-btn'),
    openUpdateDownloadBtn: document.getElementById('open-update-download-btn'),
  }

  const initialState = {
    navigation: { canGoBack: false, canGoForward: false },
    loading: { active: true },
    network: navigator.onLine ? 'unknown' : 'offline',
    theme: { mode: 'light', forcedColors: false, reduceTransparency: true },
    downloads: [],
    error: null,
    shellMode: 'toolbar',
    zoomFactor: 1,
    overlayActive: false,
    platform: '',
    appVersion: '0.5.0',
    activeProfile: { id: 'prod', name: '生产版', origin: 'https://claudeai.chat', deployEnv: 'prod' },
    profiles: [],
    settings: { autoLaunch: false, closeToTray: false, localModeEnabled: false },
    update: null,
  }
  let state = initialState
  let previousMode = initialState.shellMode

  function measureWcoReady(overlayIsActive) {
    if (overlayIsActive !== true) return false
    const probe = document.createElement('div')
    probe.style.position = 'absolute'
    probe.style.width = 'env(titlebar-area-width, -1px)'
    probe.style.height = 'env(titlebar-area-height, -1px)'
    document.body.append(probe)
    const style = getComputedStyle(probe)
    const width = Number.parseFloat(style.width)
    const height = Number.parseFloat(style.height)
    probe.remove()
    return isPositiveTitlebarGeometry(width, height)
  }

  function syncWcoReady() {
    document.documentElement.dataset.wcoReady = String(measureWcoReady(state.overlayActive === true))
    const next = Number.parseInt(document.documentElement.dataset.wcoSyncCount || '0', 10) + 1
    document.documentElement.dataset.wcoSyncCount = String(Number.isFinite(next) ? next : 1)
  }

  function send(type, details = null) {
    try {
      const payload = details ? { type, ...details } : { type }
      return bridge?.send(payload) === true
    } catch {
      renderBridgeFailure()
      return false
    }
  }

  function renderBridgeFailure() {
    elements.connectionStatus.dataset.state = 'offline'
    elements.connectionLabel.textContent = '桌面连接不可用'
  }

  function normalizedState(value) {
    if (!value || typeof value !== 'object') return state
    const navigation =
      value.navigation && typeof value.navigation === 'object' ? value.navigation : {}
    const loading = value.loading && typeof value.loading === 'object' ? value.loading : {}
    const theme = value.theme && typeof value.theme === 'object' ? value.theme : {}
    const error = value.error && typeof value.error === 'object' ? value.error : null
    const shellMode = ['toolbar', 'downloads', 'settings', 'offline'].includes(value.shellMode)
      ? value.shellMode
      : 'toolbar'
    const activeProfile =
      value.activeProfile && typeof value.activeProfile === 'object'
        ? {
            id: typeof value.activeProfile.id === 'string' ? value.activeProfile.id : 'prod',
            name: typeof value.activeProfile.name === 'string' ? value.activeProfile.name : '生产版',
            origin:
              typeof value.activeProfile.origin === 'string'
                ? value.activeProfile.origin
                : 'https://claudeai.chat',
            deployEnv:
              typeof value.activeProfile.deployEnv === 'string'
                ? value.activeProfile.deployEnv
                : 'prod',
          }
        : state.activeProfile
    const settingsObj =
      value.settings && typeof value.settings === 'object'
        ? {
            autoLaunch: value.settings.autoLaunch === true,
            closeToTray: value.settings.closeToTray === true,
            localModeEnabled: value.settings.localModeEnabled === true,
          }
        : state.settings
    return {
      navigation: {
        canGoBack: navigation.canGoBack === true,
        canGoForward: navigation.canGoForward === true,
      },
      loading: { active: loading.active === true },
      network: ['online', 'offline', 'unknown'].includes(value.network) ? value.network : 'unknown',
      theme: {
        mode: theme.mode === 'dark' ? 'dark' : 'light',
        forcedColors: theme.forcedColors === true,
        reduceTransparency: theme.reduceTransparency === true,
      },
      downloads: Array.isArray(value.downloads) ? value.downloads.slice(0, 100) : [],
      error:
        error && ['offline', 'load-failed'].includes(error.kind)
          ? {
              kind: error.kind,
              message:
                typeof error.message === 'string' && error.message.length <= 500
                  ? error.message
                  : '请检查网络连接，然后重试。',
            }
          : null,
      shellMode,
      zoomFactor:
        typeof value.zoomFactor === 'number' && Number.isFinite(value.zoomFactor)
          ? value.zoomFactor
          : 1,
      overlayActive: value.overlayActive === true,
      platform: typeof value.platform === 'string' && value.platform ? value.platform : state.platform,
      appVersion: typeof value.appVersion === 'string' && value.appVersion ? value.appVersion : '0.5.0',
      activeProfile,
      profiles: Array.isArray(value.profiles) ? value.profiles : state.profiles,
      settings: settingsObj,
      update: value.update && typeof value.update === 'object' ? value.update : state.update,
    }
  }

  function renderConnection() {
    let label = '正在连接'
    let status = 'unknown'
    if (state.network === 'offline' || state.error?.kind === 'offline') {
      label = '网络已断开'
      status = 'offline'
    } else if (state.loading.active) {
      label = '正在载入'
      status = 'loading'
    } else if (state.error?.kind === 'load-failed') {
      label = '载入失败'
      status = 'offline'
    } else if (state.network === 'online') {
      label = '已连接'
      status = 'online'
    }
    elements.connectionStatus.dataset.state = status
    elements.connectionLabel.textContent = label
    elements.loadingTrack.hidden = !state.loading.active
  }

  function renderUpdateSurface() {
    const upd = state.update
    const showPill = Boolean(upd && upd.updateAvailable === true)
    if (elements.updatePill) {
      elements.updatePill.hidden = !showPill
      if (showPill) {
        elements.updatePill.dataset.severity = upd.required ? 'required' : 'recommended'
        const ver = upd.latestVersion ? ` v${upd.latestVersion}` : ''
        elements.updatePillLabel.textContent = upd.required ? `需升级${ver}` : `新版本${ver}`
      }
    }

    if (elements.appVersionLabel) {
      elements.appVersionLabel.textContent = `v${state.appVersion}`
    }

    if (!elements.updateStatusText || !elements.openUpdateDownloadBtn || !elements.updateShaText) {
      return
    }
    if (!upd) {
      elements.updateStatusText.textContent = '点击「检查更新」获取最新桌面端版本。'
      elements.updateShaText.hidden = true
      elements.openUpdateDownloadBtn.hidden = true
      return
    }
    if (upd.status === 'required') {
      elements.updateStatusText.textContent = upd.latestVersion
        ? `服务端要求升级至 v${upd.latestVersion}（当前 v${state.appVersion}）`
        : '当前版本已低于最低支持版本，请尽快升级。'
    } else if (upd.status === 'recommended') {
      elements.updateStatusText.textContent = upd.latestVersion
        ? `发现新版本 v${upd.latestVersion}（当前 v${state.appVersion}）`
        : '服务端建议升级桌面客户端。'
    } else if (upd.status === 'up-to-date') {
      elements.updateStatusText.textContent = `当前已是最新版本（v${state.appVersion}）。`
    } else {
      elements.updateStatusText.textContent = `检查更新失败：${upd.reason || '网络异常'}`
    }

    if (typeof upd.sha256 === 'string' && upd.sha256.length > 0) {
      elements.updateShaText.hidden = false
      elements.updateShaText.textContent = `SHA-256: ${upd.sha256}`
    } else {
      elements.updateShaText.hidden = true
      elements.updateShaText.textContent = ''
    }

    elements.openUpdateDownloadBtn.hidden = !(upd.updateAvailable && upd.downloadUrl)
  }

  function renderProfilesAndSettings() {
    const active = state.activeProfile
    if (elements.settingsProfileLabel) {
      elements.settingsProfileLabel.textContent = active.id === 'prod' ? '设置' : active.name
    }
    if (elements.settingsProfileDot) {
      elements.settingsProfileDot.dataset.env = active.deployEnv || 'prod'
    }
    if (elements.workspaceTitle) {
      elements.workspaceTitle.textContent =
        active.id === 'prod' ? '桌面工作区' : `${active.name} (${active.deployEnv || 'custom'})`
    }
    if (elements.activeEnvBadge) {
      elements.activeEnvBadge.textContent = active.deployEnv || 'prod'
    }
    if (elements.settingAutoLaunch) {
      elements.settingAutoLaunch.checked = state.settings.autoLaunch === true
    }
    if (elements.settingCloseToTray) {
      elements.settingCloseToTray.checked = state.settings.closeToTray === true
    }

    if (!elements.profilesList) return
    const list =
      Array.isArray(state.profiles) && state.profiles.length > 0
        ? state.profiles
        : [{ ...active, builtin: active.id === 'prod', active: true }]

    const frag = document.createDocumentFragment()
    for (const profile of list) {
      const li = document.createElement('li')
      li.className = 'profile-item'
      li.dataset.active = String(profile.active === true)

      const meta = document.createElement('div')
      meta.className = 'profile-meta'
      const title = document.createElement('p')
      title.className = 'profile-title'
      title.textContent = `${profile.name || profile.id}`
      const envTag = document.createElement('span')
      envTag.className = 'version-pill'
      envTag.textContent = profile.deployEnv || (profile.id === 'prod' ? 'prod' : 'custom')
      title.append(envTag)
      const originP = document.createElement('p')
      originP.className = 'profile-origin'
      originP.textContent = profile.origin || ''
      originP.title = profile.origin || ''
      meta.append(title, originP)

      const actions = document.createElement('div')
      actions.className = 'profile-actions'
      if (profile.active === true) {
        const currentBadge = document.createElement('span')
        currentBadge.className = 'env-pill'
        currentBadge.textContent = '当前'
        actions.append(currentBadge)
      } else {
        const switchBtn = document.createElement('button')
        switchBtn.type = 'button'
        switchBtn.className = 'secondary-button'
        switchBtn.textContent = '切换'
        switchBtn.addEventListener('click', () => {
          void handleSwitchProfile(profile.id)
        })
        actions.append(switchBtn)
      }

      if (profile.builtin !== true && profile.id !== 'prod') {
        const removeBtn = document.createElement('button')
        removeBtn.type = 'button'
        removeBtn.className = 'secondary-button'
        removeBtn.textContent = '删除'
        removeBtn.addEventListener('click', () => {
          void handleRemoveProfile(profile.id)
        })
        actions.append(removeBtn)
      }

      li.append(meta, actions)
      frag.append(li)
    }
    elements.profilesList.replaceChildren(frag)
  }

  function setFeedback(el, message, tone = '') {
    if (!el) return
    el.textContent = message || ''
    el.dataset.tone = tone
  }

  async function handleSwitchProfile(profileId) {
    if (!bridge?.profiles?.switchProfile) return
    setFeedback(elements.profileFeedback, '正在切换实例…')
    try {
      const res = await bridge.profiles.switchProfile(profileId)
      if (res?.ok) {
        setFeedback(elements.profileFeedback, `已切换至 ${res.profile?.name || profileId}`, 'ok')
      } else {
        setFeedback(elements.profileFeedback, res?.error || '切换失败', 'error')
      }
    } catch {
      setFeedback(elements.profileFeedback, '切换实例失败', 'error')
    }
  }

  async function handleRemoveProfile(profileId) {
    if (!bridge?.profiles?.removeProfile) return
    try {
      const res = await bridge.profiles.removeProfile(profileId)
      if (res?.ok) {
        setFeedback(elements.profileFeedback, '已移除实例并清理隔离凭证', 'ok')
      } else {
        setFeedback(elements.profileFeedback, res?.error || '移除失败', 'error')
      }
    } catch {
      setFeedback(elements.profileFeedback, '移除实例失败', 'error')
    }
  }

  function downloadStatus(download) {
    if (download.state === 'completed') return '已完成'
    if (download.state === 'interrupted') return '已中断'
    if (download.state === 'cancelled') return '已取消'
    if (download.state === 'failed') return '文件不可用'
    const progress = download.progress
    if (typeof progress === 'number' && Number.isFinite(progress)) {
      return `${Math.round(Math.min(1, Math.max(0, progress)) * 100)}%`
    }
    return '正在下载'
  }

  function createDownloadItem(download) {
    if (!download || typeof download !== 'object') return null
    if (typeof download.id !== 'string' || !/^[A-Za-z0-9_-]{1,128}$/.test(download.id)) return null

    const item = document.createElement('li')
    item.className = 'download-item'
    item.dataset.downloadId = download.id
    item.dataset.state = typeof download.state === 'string' ? download.state : 'progressing'

    const icon = document.createElement('span')
    icon.className = 'download-icon'
    icon.setAttribute('aria-hidden', 'true')
    const fileIcon = document.createElement('span')
    fileIcon.className = 'fluent-icon icon-document'
    icon.append(fileIcon)

    const copy = document.createElement('div')
    copy.className = 'download-copy'
    const name = document.createElement('p')
    name.className = 'download-name'
    name.textContent =
      typeof download.name === 'string' && download.name ? download.name.slice(0, 240) : '下载文件'
    name.title = name.textContent
    const meta = document.createElement('div')
    meta.className = 'download-meta'
    const status = document.createElement('span')
    status.textContent = downloadStatus(download)
    meta.append(status)

    if (download.state === 'progressing') {
      const progress = document.createElement('progress')
      progress.max = 1
      if (typeof download.progress === 'number' && Number.isFinite(download.progress)) {
        progress.value = Math.min(1, Math.max(0, download.progress))
      }
      progress.setAttribute('aria-label', `${name.textContent} 下载进度`)
      meta.prepend(progress)
    }
    copy.append(name, meta)
    item.append(icon, copy)

    if (download.canShow === true && download.state === 'completed') {
      const showButton = document.createElement('button')
      showButton.className = 'show-download-button'
      showButton.type = 'button'
      showButton.textContent = '显示位置'
      showButton.setAttribute('aria-label', `在文件夹中显示 ${name.textContent}`)
      showButton.addEventListener('click', () => send('show-download', { id: download.id }))
      item.append(showButton)
    }
    return item
  }

  function renderDownloads() {
    const focusedElement = document.activeElement
    const focusedDownloadId = focusedElement
      ?.closest?.('.download-item')
      ?.getAttribute('data-download-id')
    const restoreDownloadAction = focusedElement?.classList?.contains('show-download-button')
    const focusWasInDialog = elements.downloadsDialog.contains(focusedElement)
    const fragment = document.createDocumentFragment()
    let renderedCount = 0
    for (const download of state.downloads) {
      const item = createDownloadItem(download)
      if (!item) continue
      fragment.append(item)
      renderedCount += 1
    }
    elements.downloadsList.replaceChildren(fragment)
    elements.downloadsEmpty.hidden = renderedCount !== 0
    elements.downloadsBadge.hidden = renderedCount === 0
    elements.downloadsBadge.textContent = renderedCount > 99 ? '99+' : String(renderedCount)
    elements.downloadsButton.setAttribute(
      'aria-label',
      renderedCount === 0 ? '下载，没有记录' : `下载，${renderedCount} 项记录`,
    )

    if (state.shellMode !== 'downloads' || !focusWasInDialog) return
    if (restoreDownloadAction && focusedDownloadId) {
      const restoredItem = [...elements.downloadsList.querySelectorAll('.download-item')].find(
        (item) => item.dataset.downloadId === focusedDownloadId,
      )
      const restoredAction = restoredItem?.querySelector('.show-download-button')
      if (restoredAction) {
        restoredAction.focus()
        return
      }
    }
    if (!elements.downloadsDialog.contains(document.activeElement)) elements.downloadsClose.focus()
  }

  function renderMode() {
    const mode = state.shellMode
    document.body.dataset.shellMode = mode
    const downloadsOpen = mode === 'downloads'
    const settingsOpen = mode === 'settings'
    const offlineOpen = mode === 'offline'
    elements.downloadsLayer.hidden = !downloadsOpen
    if (elements.settingsLayer) elements.settingsLayer.hidden = !settingsOpen
    elements.downloadsButton.setAttribute('aria-expanded', String(downloadsOpen))
    elements.downloadsButton.disabled = offlineOpen
    if (elements.settingsButton) {
      elements.settingsButton.setAttribute('aria-expanded', String(settingsOpen))
    }
    elements.moreMenuButton.disabled = mode !== 'toolbar'
    elements.offlineWorkspace.hidden = !offlineOpen

    if (offlineOpen) {
      elements.offlineTitle.textContent =
        state.error?.kind === 'load-failed' ? '页面加载失败' : '暂时无法连接'
      elements.offlineMessage.textContent = state.error?.message || '请检查网络连接，然后重试。'
      elements.offlineNetwork.textContent =
        state.error?.kind === 'load-failed'
          ? '网络可能可用，但产品页面未能完成加载。'
          : state.network === 'online'
            ? '网络已恢复，可以重新连接。'
            : state.network === 'offline'
              ? 'Windows 当前显示为离线。'
              : '正在检查网络状态。'
    }

    if (mode !== previousMode) {
      previousMode = mode
      const modalFocusTarget = downloadsOpen
        ? elements.downloadsClose
        : settingsOpen
          ? elements.settingsClose
          : offlineOpen
            ? elements.offlineRetry
            : null
      modalFocusTarget?.focus({ preventScroll: true })
      queueMicrotask(() => {
        if (state.shellMode === mode && modalFocusTarget && document.activeElement !== modalFocusTarget) {
          modalFocusTarget.focus({ preventScroll: true })
        }
      })
    }
  }

  function render(nextState) {
    state = normalizedState(nextState)
    document.documentElement.dataset.theme = state.theme.mode
    document.documentElement.dataset.forcedColors = String(state.theme.forcedColors)
    document.documentElement.dataset.reduceTransparency = String(state.theme.reduceTransparency)
    document.documentElement.dataset.overlayActive = String(state.overlayActive === true)
    if (state.platform) {
      document.body.dataset.platform = state.platform
    }
    syncWcoReady()
    const transparencyAllowed = !state.theme.forcedColors && !state.theme.reduceTransparency
    elements.commandSurface.classList.toggle('allow-transparency', transparencyAllowed)
    elements.commandSurface.classList.toggle('reduce-transparency', !transparencyAllowed)
    renderConnection()
    renderDownloads()
    renderProfilesAndSettings()
    renderUpdateSurface()
    renderMode()
  }

  function closeDownloads() {
    if (state.shellMode === 'downloads') send('downloads-close')
  }

  function closeSettings() {
    if (state.shellMode === 'settings') send('settings-close')
  }

  elements.downloadsButton.addEventListener('click', () => {
    send(state.shellMode === 'downloads' ? 'downloads-close' : 'downloads-open')
  })
  elements.settingsButton?.addEventListener('click', () => {
    send(state.shellMode === 'settings' ? 'settings-close' : 'settings-open')
  })
  elements.updatePill?.addEventListener('click', () => {
    send('settings-open')
  })
  elements.moreMenuButton.addEventListener('click', () => send('open-more-menu'))
  elements.downloadsClose.addEventListener('click', closeDownloads)
  elements.downloadsScrim.addEventListener('click', closeDownloads)
  elements.settingsClose?.addEventListener('click', closeSettings)
  elements.settingsScrim?.addEventListener('click', closeSettings)
  elements.openDownloadsFolder.addEventListener('click', () => send('open-downloads-folder'))
  elements.offlineRetry.addEventListener('click', () => send('reload'))
  elements.offlineSettings?.addEventListener('click', () => send('settings-open'))

  elements.addProfileForm?.addEventListener('submit', async (event) => {
    event.preventDefault()
    if (!bridge?.profiles?.addProfile) return
    const origin = elements.profileOriginInput?.value?.trim() || ''
    const name = elements.profileNameInput?.value?.trim() || ''
    if (!origin) return
    if (elements.addProfileSubmit) elements.addProfileSubmit.disabled = true
    setFeedback(elements.profileFeedback, '正在探测并验证实例…')
    try {
      const res = await bridge.profiles.addProfile({
        origin,
        ...(name ? { name } : {}),
      })
      if (res?.ok) {
        if (elements.profileOriginInput) elements.profileOriginInput.value = ''
        if (elements.profileNameInput) elements.profileNameInput.value = ''
        setFeedback(
          elements.profileFeedback,
          `已添加并切换至 ${res.profile?.name || res.profile?.origin || origin}`,
          'ok',
        )
      } else {
        setFeedback(elements.profileFeedback, res?.error || '实例地址无效（须为 HTTPS）', 'error')
      }
    } catch {
      setFeedback(elements.profileFeedback, '添加实例失败，请检查 HTTPS 地址', 'error')
    } finally {
      if (elements.addProfileSubmit) elements.addProfileSubmit.disabled = false
    }
  })

  elements.nativeOAuthBrowser?.addEventListener('click', async () => {
    if (!bridge?.beginNativeOAuth) return
    elements.nativeOAuthBrowser.disabled = true
    setFeedback(elements.oauthFeedback, '正在拉起系统浏览器…')
    try {
      const res = await bridge.beginNativeOAuth('browser')
      if (res?.ok) {
        const msg =
          res.callbackMode === 'loopback'
            ? '已在系统浏览器打开授权页，确认后将自动返回桌面端'
            : '已在系统浏览器打开授权页，完成后请点击返回桌面端'
        setFeedback(elements.oauthFeedback, msg, 'ok')
      } else {
        setFeedback(elements.oauthFeedback, res?.error || '拉起浏览器登录失败', 'error')
      }
    } catch {
      setFeedback(elements.oauthFeedback, '拉起浏览器登录失败', 'error')
    } finally {
      elements.nativeOAuthBrowser.disabled = false
    }
  })

  elements.nativeOAuthLinuxdo?.addEventListener('click', async () => {
    if (!bridge?.beginNativeOAuth) return
    setFeedback(elements.oauthFeedback, '正在拉起系统浏览器…')
    try {
      const res = await bridge.beginNativeOAuth('linuxdo')
      setFeedback(
        elements.oauthFeedback,
        res?.ok ? '已在浏览器打开 Linux.do 授权，完成后自动返回桌面端' : res?.error || '拉起登录失败',
        res?.ok ? 'ok' : 'error',
      )
    } catch {
      setFeedback(elements.oauthFeedback, '拉起登录失败', 'error')
    }
  })

  elements.nativeOAuthGithub?.addEventListener('click', async () => {
    if (!bridge?.beginNativeOAuth) return
    setFeedback(elements.oauthFeedback, '正在拉起 GitHub 关联…')
    try {
      const res = await bridge.beginNativeOAuth('github')
      setFeedback(
        elements.oauthFeedback,
        res?.ok
          ? '已在浏览器打开 GitHub 关联授权'
          : res?.error === 'access-token-required'
            ? '请先登录当前实例后再关联 GitHub'
            : res?.error || '拉起 GitHub 关联失败',
        res?.ok ? 'ok' : 'error',
      )
    } catch {
      setFeedback(elements.oauthFeedback, '拉起 GitHub 关联失败', 'error')
    }
  })

  elements.settingAutoLaunch?.addEventListener('change', async (event) => {
    if (!bridge?.settings?.setAutoLaunch) return
    await bridge.settings.setAutoLaunch(event.target.checked === true)
  })

  elements.settingCloseToTray?.addEventListener('change', async (event) => {
    if (!bridge?.settings?.setCloseToTray) return
    await bridge.settings.setCloseToTray(event.target.checked === true)
  })

  elements.openLocalSettingsBtn?.addEventListener('click', async () => {
    if (bridge?.localSettings?.open) {
      await bridge.localSettings.open()
    } else {
      send('open-local-settings')
    }
  })

  elements.checkUpdateBtn?.addEventListener('click', async () => {
    if (!bridge?.update?.check) return
    elements.checkUpdateBtn.disabled = true
    if (elements.updateStatusText) elements.updateStatusText.textContent = '正在检查更新…'
    try {
      await bridge.update.check()
    } finally {
      elements.checkUpdateBtn.disabled = false
    }
  })

  elements.openUpdateDownloadBtn?.addEventListener('click', async () => {
    if (!bridge?.update?.openDownload) return
    await bridge.update.openDownload()
  })

  function trapFocus(event, dialogEl) {
    if (!dialogEl) return
    const focusable = [
      ...dialogEl.querySelectorAll('button:not(:disabled), input:not(:disabled), [tabindex="0"]'),
    ]
    if (focusable.length === 0) return
    const first = focusable[0]
    const last = focusable[focusable.length - 1]
    if (event.shiftKey && document.activeElement === first) {
      event.preventDefault()
      last.focus()
    } else if (!event.shiftKey && document.activeElement === last) {
      event.preventDefault()
      first.focus()
    }
  }

  document.addEventListener('keydown', (event) => {
    if (event.key === 'Escape' && state.shellMode === 'downloads') {
      event.preventDefault()
      closeDownloads()
    } else if (event.key === 'Escape' && state.shellMode === 'settings') {
      event.preventDefault()
      closeSettings()
    }
    if (event.key === 'Tab' && state.shellMode === 'downloads') {
      trapFocus(event, elements.downloadsDialog)
    } else if (event.key === 'Tab' && state.shellMode === 'settings') {
      trapFocus(event, elements.settingsDialog)
    }
  })

  window.addEventListener('offline', () => render({ ...state, network: 'offline' }))
  window.addEventListener('online', () => render({ ...state, network: 'online' }))
  attachWcoGeometryListeners({
    window,
    overlay: globalThis.navigator?.windowControlsOverlay,
    onChange: syncWcoReady,
  })

  render(initialState)
  document.documentElement.dataset.initialTransparencyAllowed = String(
    elements.commandSurface.classList.contains('allow-transparency'),
  )
  if (!bridge || typeof bridge.send !== 'function' || typeof bridge.subscribe !== 'function') {
    renderBridgeFailure()
    return
  }
  bridge.subscribe(render)
  send('ready')
}
