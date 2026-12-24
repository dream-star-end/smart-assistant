
const UPDATE_DOWNLOAD_STATUSES = new Set([
  'idle',
  'downloading',
  'verifying',
  'ready',
  'installing',
  'error',
])

export const OFFLINE_RETRY_DELAYS_MS = Object.freeze([3000, 6000, 12000, 30000])

const UPDATE_ERROR_MESSAGES = {
  SHA256_MISMATCH: '安装包完整性校验未通过，文件可能已损坏，请重试下载或使用浏览器下载。',
  INVALID_SHA256: '更新校验信息异常，请重新检查更新或使用浏览器下载。',
  INVALID_URL: '下载地址无效，请稍后重试或使用浏览器下载。',
  HTTPS_REQUIRED: '下载链接安全校验未通过，请重试或使用浏览器下载。',
  INSECURE_URL: '下载链接安全校验未通过，请重试或使用浏览器下载。',
  INSECURE_REDIRECT: '下载跳转链接安全校验未通过，请重试或使用浏览器下载。',
  INVALID_REDIRECT: '下载跳转地址异常，请稍后重试或使用浏览器下载。',
  TOO_MANY_REDIRECTS: '下载重定向次数过多，请重试或使用浏览器下载。',
  HTTP_ERROR: '更新服务暂时不可用，请稍后重试或使用浏览器下载。',
  FETCH_UNAVAILABLE: '当前环境无法直接下载更新，请使用浏览器下载。',
  DOWNLOAD_IN_PROGRESS: '更新正在下载中，请稍候。',
  STALL_TIMEOUT: '下载网络连接超时，请检查网络后重试。',
  TIMEOUT: '下载网络连接超时，请检查网络后重试。',
  NETWORK_ERROR: '网络连接中断，请检查网络后重试。',
  ENOTFOUND: '网络连接中断，请检查网络后重试。',
  ECONNRESET: '网络连接中断，请检查网络后重试。',
  ECONNREFUSED: '网络连接中断，请检查网络后重试。',
  ETIMEDOUT: '下载网络连接超时，请检查网络后重试。',
  NO_DOWNLOAD_URL: '未找到当前平台的有效安装包下载地址。',
  INVALID_FILENAME: '安装包文件名未通过安全校验，已停止下载。',
  INVALID_UPDATES_DIR: '更新存储目录不可用，请重启应用后重试。',
  INVALID_FILE_PATH: '本地安装包路径异常，请重新下载。',
  FS_ERROR: '写入更新文件失败，请检查磁盘空间和权限后重试。',
  EMPTY_BODY: '未获取到有效的更新文件，请检查网络后重试。',
  FILE_MISSING: '本地安装包文件不存在或已被移除，请重新下载。',
  FILE_READ_ERROR: '无法读取本地安装包文件，请重新下载。',
  INSTALL_IN_PROGRESS: '正在启动更新程序，请稍候。',
  NOT_READY: '更新尚未准备就绪，请重新检查更新。',
  INSTALL_LAUNCH_FAILED: '系统未能启动安装程序。从简仍在运行，请检查系统提示后重试。',
  OPEN_INSTALLER_UNAVAILABLE: '当前环境无法直接打开安装包，请使用浏览器下载。',
  OPEN_INSTALLER_FAILED: '无法打开安装包，请检查系统提示后重试。',
  REVEAL_UNAVAILABLE: '当前环境不支持打开更新文件位置。',
  INCOMPLETE_DOWNLOAD: '下载的文件大小不符，已停止安装。请重新下载。',
  ENOSPC: '磁盘可用空间不足，请清理空间后重试。',
  EACCES: '无法写入更新目录，请检查文件访问权限。',
  EPERM: '没有足够权限写入更新目录，请检查系统权限后重试。',
  EIO: '磁盘读写异常，请检查磁盘状态后重试。',
  ABORTED: '已取消更新下载。',
  CANCELLED: '已取消更新下载。',
  DOWNLOAD_ABORTED: '已取消更新下载。',
  DOWNLOAD_FAILED: '更新下载失败，请检查网络后重试。',
}

export function extractServerOrigin(rawInput) {
  const raw = String(rawInput || '').trim()
  if (!raw) return ''
  try {
    const parsed = new URL(raw)
    if (!['https:', 'http:'].includes(parsed.protocol)) return raw
    if (parsed.username || parsed.password) return raw
    return parsed.origin
  } catch {
    return raw
  }
}

export function formatOAuthError(codeOrMessage, fallback = '登录未能完成，请稍后重试。') {
  const raw = String(codeOrMessage || '').trim()
  if (!raw) return fallback
  const map = {
    'unknown-profile': '未找到当前服务器配置，请刷新后重试。',
    'unsupported-provider': '当前服务器不支持该登录方式。',
    'missing-authorize-location': '服务器未返回有效的授权地址，请稍后重试。',
    'invalid-authorize-url': '授权地址无效，请联系服务器管理员或稍后重试。',
    'invalid-authorize-location': '授权地址格式异常，请稍后重试。',
    'invalid-start-response': '服务器返回数据异常，请稍后重试。',
    'access-token-required': '请先登录当前服务器后再关联 GitHub 账号。',
    'exchange-failed': '登录凭证校验失败，请重新在浏览器中授权。',
    'web-session-failed': '建立登录会话失败，请稍后重试。',
    'browser-login-failed': '无法启动浏览器登录，请检查默认浏览器设置后重试。',
    access_denied: '已取消授权登录。',
    'auth-failed': '登录未能完成，请重试。',
    forbidden: '当前操作未获授权，请重试。',
  }
  if (map[raw]) return map[raw]
  if (/^http-\d+$/i.test(raw)) return '服务器响应异常，请稍后重试。'
  if (/[\u4e00-\u9fa5]/.test(raw)) return raw
  return fallback
}

export function formatVersionTag(version) {
  if (typeof version !== 'string') return ''
  const trimmed = version.trim().replace(/^v/i, '')
  return trimmed ? `v${trimmed}` : ''
}

export function formatBytesToMb(bytes) {
  if (typeof bytes !== 'number' || !Number.isFinite(bytes) || bytes < 0) return '0.0 MB'
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`
}

export function formatSpeed(bytesPerSecond) {
  if (typeof bytesPerSecond !== 'number' || !Number.isFinite(bytesPerSecond) || bytesPerSecond <= 0) {
    return ''
  }
  if (bytesPerSecond >= 1024 * 1024) {
    return `${(bytesPerSecond / (1024 * 1024)).toFixed(1)} MB/s`
  }
  if (bytesPerSecond >= 1024) {
    return `${Math.round(bytesPerSecond / 1024)} KB/s`
  }
  return `${Math.round(bytesPerSecond)} B/s`
}

export function normalizeUpdateDownloadState(value) {
  const raw = value && typeof value === 'object' ? value : {}
  const status = UPDATE_DOWNLOAD_STATUSES.has(raw.status) ? raw.status : 'idle'
  const downloadedBytes =
    typeof raw.downloadedBytes === 'number' &&
    Number.isFinite(raw.downloadedBytes) &&
    raw.downloadedBytes >= 0
      ? raw.downloadedBytes
      : 0
  const totalBytes =
    typeof raw.totalBytes === 'number' && Number.isFinite(raw.totalBytes) && raw.totalBytes > 0
      ? raw.totalBytes
      : null
  const percent =
    typeof raw.percent === 'number' && Number.isFinite(raw.percent)
      ? Math.max(0, Math.min(100, Math.round(raw.percent)))
      : null
  const bytesPerSecond =
    typeof raw.bytesPerSecond === 'number' &&
    Number.isFinite(raw.bytesPerSecond) &&
    raw.bytesPerSecond >= 0
      ? raw.bytesPerSecond
      : null

  return {
    status,
    targetVersion: typeof raw.targetVersion === 'string' && raw.targetVersion ? raw.targetVersion : null,
    fileName: typeof raw.fileName === 'string' && raw.fileName ? raw.fileName : null,
    downloadedBytes,
    totalBytes,
    percent,
    bytesPerSecond,
    filePath: typeof raw.filePath === 'string' && raw.filePath ? raw.filePath : null,
    expectedSha256:
      typeof raw.expectedSha256 === 'string' && raw.expectedSha256 ? raw.expectedSha256 : null,
    actualSha256: typeof raw.actualSha256 === 'string' && raw.actualSha256 ? raw.actualSha256 : null,
    verified: raw.verified === true,
    error: typeof raw.error === 'string' && raw.error ? raw.error : null,
    errorCode: typeof raw.errorCode === 'string' && raw.errorCode ? raw.errorCode : null,
    platformAction:
      raw.platformAction === 'install-and-relaunch' ? 'install-and-relaunch' : 'open-installer',
  }
}

export function formatUpdateDownloadError(dl) {
  const code = typeof dl?.errorCode === 'string' ? dl.errorCode : ''
  if (code && UPDATE_ERROR_MESSAGES[code]) {
    return UPDATE_ERROR_MESSAGES[code]
  }
  if (dl?.error === 'no-download-url') return UPDATE_ERROR_MESSAGES.NO_DOWNLOAD_URL
  return '更新未完成，请重新检查网络和可用存储空间。'
}

export function computeUpdateUiModel({
  appVersion = '0.5.0',
  update = null,
  updateDownload = null,
  isChecking = false,
} = {}) {
  const dl = normalizeUpdateDownloadState(updateDownload)
  const upd = update && typeof update === 'object' ? update : null
  const newer = upd?.updateAvailable && upd.newerRelease !== false && Boolean(upd.latestVersion)
  const verTag = formatVersionTag(dl.targetVersion || (newer ? upd.latestVersion : null))
  const hasBrowserUrl = Boolean(newer && (upd.downloadUrl || upd.releasePageUrl))
  const hasDirectDownloadUrl = Boolean(newer && (
    upd.canDownloadInApp === true ? upd.installerUrl :
    upd.canDownloadInApp == null && upd.downloadUrl && upd.downloadUrl !== upd.releasePageUrl &&
      /^[a-f0-9]{64}$/i.test(upd.sha256)
  ))
  const severity = upd?.required ? 'required' : 'recommended'

  let pill = { visible: false, state: 'idle', severity, label: '' }
  if (dl.status === 'downloading') {
    pill = {
      visible: true,
      state: 'downloading',
      severity,
      label: dl.percent != null ? `正在下载 ${dl.percent}%` : '正在下载更新…',
    }
  } else if (dl.status === 'verifying') {
    pill = { visible: true, state: 'verifying', severity, label: '正在校验更新…' }
  } else if (dl.status === 'ready') {
    pill = {
      visible: true,
      state: 'ready',
      severity,
      label: !dl.verified ? '更新未就绪' : verTag ? `${verTag} 已就绪 · 重启并更新` : '更新已就绪 · 重启并更新',
    }
  } else if (dl.status === 'installing') {
    pill = { visible: true, state: 'installing', severity, label: '正在安装更新…' }
  } else if (upd && upd.updateAvailable === true) {
    const labelPrefix = upd.required ? '需升级' : newer ? '发现新版本' : '检查更新'
    pill = {
      visible: true,
      state: upd.required ? 'required' : 'available',
      severity,
      label: verTag ? `${labelPrefix} ${verTag}` : labelPrefix,
    }
  }

  let progress = {
    visible: false,
    indeterminate: false,
    percent: 0,
    state: 'downloading',
    bytesText: '',
    speedText: '',
  }
  if (dl.status === 'downloading') {
    const speed = formatSpeed(dl.bytesPerSecond)
    const bytesText =
      dl.totalBytes != null
        ? `${formatBytesToMb(dl.downloadedBytes)} / ${formatBytesToMb(dl.totalBytes)}`
        : `已下载 ${formatBytesToMb(dl.downloadedBytes)}`
    const speedText =
      dl.percent != null
        ? speed
          ? `${dl.percent}% · ${speed}`
          : `${dl.percent}%`
        : speed
    progress = {
      visible: true,
      indeterminate: dl.percent == null,
      percent: dl.percent ?? 0,
      state: 'downloading',
      bytesText,
      speedText,
    }
  } else if (dl.status === 'verifying') {
    progress = {
      visible: true,
      indeterminate: false,
      percent: 100,
      state: 'verifying',
      bytesText:
        dl.totalBytes != null
          ? `${formatBytesToMb(dl.downloadedBytes)} / ${formatBytesToMb(dl.totalBytes)}`
          : `已下载 ${formatBytesToMb(dl.downloadedBytes)}`,
      speedText: '正在校验安装包…',
    }
  } else if (dl.status === 'ready') {
    progress = {
      visible: true,
      indeterminate: false,
      percent: 100,
      state: 'ready',
      bytesText:
        dl.totalBytes != null
          ? formatBytesToMb(dl.totalBytes)
          : formatBytesToMb(dl.downloadedBytes),
      speedText: '100% · 下载完成',
    }
  }

  const verifyBadge = { visible: false, tone: '', text: '' }
  const shaText = ''

  let statusText = '点击「检查更新」获取最新桌面端版本。'
  let statusTone = ''
  let checkDisabled = isChecking
  let primary = { visible: false, disabled: false, text: '立即更新', action: null }
  let cancel = { visible: false, disabled: false, text: '取消下载' }
  const reveal = { visible: false, disabled: false, text: '打开所在文件夹' }
  const browserFallback = {
    visible: false,
    disabled: isChecking,
    text: hasDirectDownloadUrl || !upd?.releasePageUrl ? '浏览器下载' : '查看发布页',
  }
  let installHint = ''

  if (dl.status === 'downloading') {
    statusText = verTag ? `正在下载 ${verTag}…` : '正在下载更新…'
    checkDisabled = true
    primary = { visible: true, disabled: true, text: '下载中…', action: 'download' }
    cancel = { visible: true, disabled: false, text: '取消下载' }
  } else if (dl.status === 'verifying') {
    statusText = verTag ? `正在准备 ${verTag}…` : '正在准备更新…'
    checkDisabled = true
    primary = { visible: true, disabled: true, text: '准备中…', action: 'download' }
    cancel = { visible: true, disabled: false, text: '取消下载' }
  } else if (dl.status === 'ready') {
    statusText = dl.verified
      ? `${verTag || '新版本'} 已就绪，重启应用即可完成更新。`
      : '更新尚未准备就绪，请重新检查更新。'
    primary = {
      visible: dl.verified,
      disabled: !dl.verified,
      text: '重启并更新',
      action: 'install',
    }
    if (dl.platformAction === 'open-installer') {
      installHint = '打开后将 从简 拖入「应用程序」并重启即可完成升级'
    }
  } else if (dl.status === 'installing') {
    statusText = '正在启动更新…'
    checkDisabled = true
    primary = { visible: true, disabled: true, text: '正在更新…', action: 'install' }
  } else if (dl.status === 'error') {
    statusText = formatUpdateDownloadError(dl)
    statusTone = 'error'
    primary = { visible: hasDirectDownloadUrl, disabled: false, text: '立即更新', action: 'download' }
    browserFallback.visible = hasBrowserUrl
  } else {
    if (isChecking) {
      statusText = '正在检查更新…'
    } else if (!upd) {
      statusText = '点击「检查更新」获取最新桌面端版本。'
    } else if (upd.updateAvailable && upd.newerRelease === false) {
      statusText = upd.required ? '需要升级，但暂未获取到更高版本，请稍后再试。' : '当前已是可用最新版本。'
    } else if (upd.status === 'required') {
      statusText = upd.latestVersion
        ? `请更新至 ${formatVersionTag(upd.latestVersion)}（当前 v${appVersion}）`
        : '当前版本较低，请尽快更新。'
    } else if (upd.status === 'recommended') {
      statusText = upd.latestVersion
        ? `发现新版本 ${formatVersionTag(upd.latestVersion)}（当前 v${appVersion}）`
        : '发现可用新版本，建议更新。'
    } else if (upd.status === 'up-to-date') {
      statusText = `当前已是最新版本（v${appVersion}）。`
    } else {
      statusText = upd.reason === 'timeout' ? '检查更新超时，请稍后重试。'
        : ['invalid-version', 'invalid-payload'].includes(upd.reason)
          ? '暂未获取到有效的版本信息，请稍后重试。'
          : '暂时无法检查更新，请检查网络后重试。'
      statusTone = 'error'
    }

    if (hasDirectDownloadUrl) {
      primary = { visible: true, disabled: false, text: '立即更新', action: 'download' }
    }
    browserFallback.visible = hasBrowserUrl
    if (newer && !hasDirectDownloadUrl && !isChecking) {
      installHint = upd.externalOnly ? '请前往浏览器查看并下载最新安装包。'
        : '暂未获取到当前系统的安装包，请稍后再检查。'
    }
  }
  if (isChecking) {
    statusText = '正在检查更新…'
    statusTone = ''
    primary.disabled = true
  }

  return {
    pill,
    statusText,
    statusTone,
    progress,
    verifyBadge,
    shaText,
    buttons: {
      checkDisabled,
      primary,
      cancel,
      reveal,
      browserFallback,
    },
    installHint,
  }
}

if (typeof document !== 'undefined') {
  const fixtureName = document.documentElement?.dataset?.auroraFixture

  if (fixtureName === 'smoke-product') {
    initializeSmokeProduct()
  } else if (fixtureName !== 'unit-test') {
    initializeShell()
  }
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

export function initializeShell() {
  const bridge = globalThis.auroraDesktop
  const elements = {
    downloadsBadge: document.getElementById('downloads-badge'),
    downloadsClose: document.getElementById('downloads-close'),
    downloadsDialog: document.getElementById('downloads-dialog'),
    downloadsEmpty: document.getElementById('downloads-empty'),
    downloadsLayer: document.getElementById('downloads-layer'),
    downloadsList: document.getElementById('downloads-list'),
    downloadsScrim: document.getElementById('downloads-scrim'),
    offlineMessage: document.getElementById('offline-message'),
    offlineNetwork: document.getElementById('offline-network'),
    offlineRetry: document.getElementById('offline-retry'),
    offlineDownloads: document.getElementById('offline-downloads'),
    offlineSettings: document.getElementById('offline-settings'),
    offlineTitle: document.getElementById('offline-title'),
    offlineWorkspace: document.getElementById('offline-workspace'),
    openDownloadsFolder: document.getElementById('open-downloads-folder'),
    updatePill: document.getElementById('update-pill'),
    updatePillLabel: document.getElementById('update-pill-label'),
    settingsLayer: document.getElementById('settings-layer'),
    settingsScrim: document.getElementById('settings-scrim'),
    settingsDialog: document.getElementById('settings-dialog'),
    settingsClose: document.getElementById('settings-close'),
    advancedServerDisclosure: document.getElementById('advanced-server-disclosure'),
    advancedServerSummary: document.getElementById('advanced-server-summary'),
    activeEnvBadge: document.getElementById('active-env-badge'),
    profilesList: document.getElementById('profiles-list'),
    addProfileForm: document.getElementById('add-profile-form'),
    profileOriginInput: document.getElementById('profile-origin-input'),
    profileNameInput: document.getElementById('profile-name-input'),
    addProfileSubmit: document.getElementById('add-profile-submit'),
    profileFeedback: document.getElementById('profile-feedback'),
    settingAutoLaunch: document.getElementById('setting-auto-launch'),
    settingCloseToTray: document.getElementById('setting-close-to-tray'),
    settingRemoteAccess: document.getElementById('setting-remote-access'),
    openLocalSettingsBtn: document.getElementById('open-local-settings-btn'),
    updateSection: document.getElementById('update-section'),
    appVersionLabel: document.getElementById('app-version-label'),
    updateVerifyBadge: document.getElementById('update-verify-badge'),
    updateStatusText: document.getElementById('update-status-text'),
    updateProgressContainer: document.getElementById('update-progress-container'),
    updateProgressTrack: document.getElementById('update-progress-track'),
    updateProgressFill: document.getElementById('update-progress-fill'),
    updateProgressBytes: document.getElementById('update-progress-bytes'),
    updateProgressSpeed: document.getElementById('update-progress-speed'),
    updatePlatform: document.getElementById('update-platform'),
    updateDetails: document.getElementById('update-details'),
    updateNotes: document.getElementById('update-notes'),
    updateSignature: document.getElementById('update-signature'),
    updateShaText: document.getElementById('update-sha-text'),
    checkUpdateBtn: document.getElementById('check-update-btn'),
    downloadUpdateBtn: document.getElementById('download-update-btn'),
    cancelUpdateDownloadBtn: document.getElementById('cancel-update-download-btn'),
    revealUpdateDownloadBtn: document.getElementById('reveal-update-download-btn'),
    openUpdateDownloadBtn: document.getElementById('open-update-download-btn'),
    updateInstallHint: document.getElementById('update-install-hint'),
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
    platform: '',
    appVersion: '0.5.0',
    activeProfile: { id: 'prod', name: '从简官方云端', origin: 'https://claudeai.chat', deployEnv: 'prod' },
    profiles: [],
    settings: { autoLaunch: false, closeToTray: false, localModeEnabled: false, remoteAccess: false },
    update: null,
    updateDownload: normalizeUpdateDownloadState(null),
  }
  let state = initialState
  let previousMode = initialState.shellMode
  let isCheckingUpdate = false
  let pendingUpdateActionError = null
  let profileGeneration = 0
  let wasOffline = navigator.onLine === false
  let offlineRetryTimer = null
  let offlineRetryAttempt = 0
  let hadCustomServers = false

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
    const failure = document.getElementById('bridge-failure')
    if (failure) failure.hidden = false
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
            name: typeof value.activeProfile.name === 'string' ? value.activeProfile.name : '从简官方云端',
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
            localConnected: value.settings.localConnected === true,
            remoteAccess: value.settings.remoteAccess === true,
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
      platform: typeof value.platform === 'string' && value.platform ? value.platform : state.platform,
      appVersion: typeof value.appVersion === 'string' && value.appVersion ? value.appVersion : '0.5.0',
      activeProfile,
      profiles: Array.isArray(value.profiles) ? value.profiles : state.profiles,
      settings: settingsObj,
      checkingUpdate: value.checkingUpdate === true,
      update: Object.hasOwn(value, 'update')
        ? (value.update && typeof value.update === 'object' ? value.update : null)
        : state.update,
      updateDownload: Object.hasOwn(value, 'updateDownload')
        ? normalizeUpdateDownloadState(value.updateDownload)
        : state.updateDownload,
    }
  }

  async function callUpdateAction(action) {
    const clarvyShell = globalThis.clarvyShell
    if (typeof clarvyShell?.updateAction === 'function') {
      return clarvyShell.updateAction({ action })
    }
    if (typeof bridge?.updateAction === 'function') {
      return bridge.updateAction({ action })
    }
    const methodMap = {
      check: 'check',
      download: 'download',
      'cancel-download': 'cancelDownload',
      install: 'install',
      'reveal-download': 'revealDownload',
      'open-download': 'openDownload',
    }
    const method = methodMap[action]
    if (method && typeof bridge?.update?.[method] === 'function') {
      return bridge.update[method]()
    }
    if (typeof bridge?.update?.action === 'function') {
      return bridge.update.action({ action })
    }
    return { ok: false, error: 'bridge-unavailable' }
  }

  function renderUpdateSurface() {
    const model = computeUpdateUiModel({
      appVersion: state.appVersion,
      update: state.update,
      updateDownload: state.updateDownload,
      isChecking: isCheckingUpdate || state.checkingUpdate,
    })

    if (elements.updatePill) {
      elements.updatePill.hidden = !model.pill.visible
      elements.updatePill.dataset.state = model.pill.state
      elements.updatePill.dataset.severity = model.pill.severity
      if (model.pill.visible && elements.updatePillLabel) {
        elements.updatePillLabel.textContent = model.pill.label
      }
    }

    if (elements.appVersionLabel) {
      elements.appVersionLabel.hidden = model.pill.visible
      elements.appVersionLabel.textContent = `v${state.appVersion}`
    }

    const release = state.update
    if (elements.updatePlatform) {
      elements.updatePlatform.textContent = ''
      elements.updatePlatform.hidden = true
    }
    if (elements.updateDetails) {
      const notes = release?.newerRelease ? release.notes?.trim() : ''
      elements.updateNotes.textContent = notes || ''
      elements.updateNotes.hidden = !notes
      elements.updateDetails.hidden = !notes
      elements.updateSignature.hidden = true
    }
    if (elements.updateStatusText) {
      elements.updateStatusText.textContent = pendingUpdateActionError || model.statusText
      elements.updateStatusText.dataset.tone = pendingUpdateActionError ? 'error' : model.statusTone
    }

    if (elements.updateProgressContainer) {
      elements.updateProgressContainer.hidden = !model.progress.visible
      if (model.progress.visible) {
        if (elements.updateProgressTrack) {
          elements.updateProgressTrack.dataset.indeterminate = String(model.progress.indeterminate)
          elements.updateProgressTrack.dataset.state = model.progress.state
          elements.updateProgressTrack.setAttribute('aria-valuenow', String(model.progress.percent))
        }
        if (elements.updateProgressFill) {
          elements.updateProgressFill.style.width = model.progress.indeterminate
            ? ''
            : `${model.progress.percent}%`
        }
        if (elements.updateProgressBytes) {
          elements.updateProgressBytes.textContent = model.progress.bytesText
        }
        if (elements.updateProgressSpeed) {
          elements.updateProgressSpeed.textContent = model.progress.speedText
        }
      }
    }

    if (elements.updateVerifyBadge) {
      elements.updateVerifyBadge.hidden = !model.verifyBadge.visible
      elements.updateVerifyBadge.dataset.tone = model.verifyBadge.tone
      elements.updateVerifyBadge.textContent = model.verifyBadge.text
    }

    if (elements.updateShaText) {
      elements.updateShaText.hidden = !model.shaText
      elements.updateShaText.textContent = model.shaText
    }

    if (elements.checkUpdateBtn) {
      elements.checkUpdateBtn.disabled = model.buttons.checkDisabled
    }

    if (elements.downloadUpdateBtn) {
      elements.downloadUpdateBtn.hidden = !model.buttons.primary.visible
      elements.downloadUpdateBtn.disabled = model.buttons.primary.disabled
      elements.downloadUpdateBtn.textContent = model.buttons.primary.text
      elements.downloadUpdateBtn.dataset.action = model.buttons.primary.action || ''
    }

    if (elements.cancelUpdateDownloadBtn) {
      elements.cancelUpdateDownloadBtn.hidden = !model.buttons.cancel.visible
      elements.cancelUpdateDownloadBtn.disabled = model.buttons.cancel.disabled
      elements.cancelUpdateDownloadBtn.textContent = model.buttons.cancel.text
    }

    if (elements.revealUpdateDownloadBtn) {
      elements.revealUpdateDownloadBtn.hidden = !model.buttons.reveal.visible
      elements.revealUpdateDownloadBtn.disabled = model.buttons.reveal.disabled
      elements.revealUpdateDownloadBtn.textContent = model.buttons.reveal.text
    }

    if (elements.openUpdateDownloadBtn) {
      elements.openUpdateDownloadBtn.hidden = !model.buttons.browserFallback.visible
      elements.openUpdateDownloadBtn.disabled = model.buttons.browserFallback.disabled
      elements.openUpdateDownloadBtn.textContent = model.buttons.browserFallback.text
    }

    if (elements.updateInstallHint) {
      elements.updateInstallHint.hidden = !model.installHint
      elements.updateInstallHint.textContent = model.installHint
    }
  }

  function hasCustomServerProfiles() {
    if (state.activeProfile.id !== 'prod') return true
    return Array.isArray(state.profiles) && state.profiles.some((p) => p && p.id !== 'prod' && p.builtin !== true)
  }

  let profilesKey = ''
  function renderProfilesAndSettings() {
    const localSummary = document.getElementById('local-summary')
    if (localSummary) localSummary.textContent = state.settings.localConnected
      ? '已就绪 · 管理已授权文件夹与待确认操作'
      : state.settings.localModeEnabled ? '正在连接 · 查看我的电脑状态' : '连接这台电脑，管理已授权文件夹'
    const active = state.activeProfile
    const hasCustom = hasCustomServerProfiles()
    if (elements.advancedServerDisclosure) {
      if (hasCustom && !hadCustomServers) {
        elements.advancedServerDisclosure.open = true
      } else if (!hasCustom && hadCustomServers) {
        elements.advancedServerDisclosure.open = false
      }
      hadCustomServers = hasCustom
    }
    if (elements.advancedServerSummary) {
      elements.advancedServerSummary.textContent = hasCustom
        ? '服务器与私有部署'
        : '高级设置 → 连接私有/企业服务'
    }
    if (elements.activeEnvBadge) {
      elements.activeEnvBadge.hidden = state.profiles.length < 2
      elements.activeEnvBadge.textContent = state.profiles.length + ' 个服务'
    }
    if (elements.settingAutoLaunch) {
      elements.settingAutoLaunch.checked = state.settings.autoLaunch === true
    }
    if (elements.settingCloseToTray) {
      elements.settingCloseToTray.checked = state.settings.closeToTray === true
    }
    if (elements.settingRemoteAccess) {
      elements.settingRemoteAccess.checked = state.settings.remoteAccess === true
    }

    if (!elements.profilesList) return
    // Download progress and connectivity updates must not destroy keyboard focus.
    const nextKey = JSON.stringify([active, state.profiles])
    if (profilesKey === nextKey) return
    profilesKey = nextKey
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
      title.title = profile.name || profile.id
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
        removeBtn.textContent = '移除'
        removeBtn.setAttribute('aria-label', '移除服务器：' + (profile.name || profile.id))
        const reset = () => {
          removeBtn.textContent = '移除'
          removeBtn.dataset.confirm = 'false'
          removeBtn.setAttribute('aria-label', '移除服务器：' + (profile.name || profile.id))
        }
        removeBtn.addEventListener('blur', reset)
        removeBtn.addEventListener('click', () => {
          if (removeBtn.dataset.confirm !== 'true') {
            removeBtn.focus()
            removeBtn.dataset.confirm = 'true'
            removeBtn.textContent = '确认移除'
            removeBtn.setAttribute('aria-label', '确认移除服务器：' + (profile.name || profile.id))
            setFeedback(elements.profileFeedback, '移除后需要重新登录，云端对话不受影响。点击其他位置取消。')
            return
          }
          reset()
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
    setFeedback(elements.profileFeedback, '正在切换服务…')
    try {
      const res = await bridge.profiles.switchProfile(profileId)
      if (res?.ok) {
        setFeedback(elements.profileFeedback, `已切换至 ${res.profile?.name || profileId}`, 'ok')
      } else {
        setFeedback(elements.profileFeedback, res?.error || '切换失败', 'error')
      }
    } catch {
      setFeedback(elements.profileFeedback, '切换服务失败', 'error')
    }
  }

  async function handleRemoveProfile(profileId) {
    if (!bridge?.profiles?.removeProfile) return
    try {
      const res = await bridge.profiles.removeProfile(profileId)
      if (res?.ok) {
        setFeedback(elements.profileFeedback, '已移除服务，云端对话不受影响。', 'ok')
      } else {
        setFeedback(elements.profileFeedback, res?.error || '移除失败', 'error')
      }
    } catch {
      setFeedback(elements.profileFeedback, '移除服务失败', 'error')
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

  const downloadItemNodes = new Map()
  let lastRenderedDownloadIds = []
  let lastHiddenDownloadStructureKey = ''

  function validDownloadEntry(download) {
    return (
      !!download &&
      typeof download === 'object' &&
      typeof download.id === 'string' &&
      /^[A-Za-z0-9_-]{1,128}$/.test(download.id)
    )
  }

  function downloadsStructureKey(downloads) {
    if (!Array.isArray(downloads) || downloads.length === 0) return ''
    const parts = []
    for (const download of downloads) {
      if (!validDownloadEntry(download)) continue
      const nextState = typeof download.state === 'string' ? download.state : 'progressing'
      const nextName =
        typeof download.name === 'string' && download.name ? download.name.slice(0, 240) : '下载文件'
      const hasFiniteProgress =
        typeof download.progress === 'number' && Number.isFinite(download.progress) ? '1' : '0'
      parts.push(
        `${download.id}:${nextState}:${download.canShow === true ? 1 : 0}:${hasFiniteProgress}:${nextName}`,
      )
    }
    return parts.join('\u0001')
  }

  function updateDownloadItemRecord(record, download) {
    const nextState = typeof download.state === 'string' ? download.state : 'progressing'
    if (record.item.dataset.state !== nextState) {
      record.item.dataset.state = nextState
    }

    const nextName =
      typeof download.name === 'string' && download.name ? download.name.slice(0, 240) : '下载文件'
    if (record.nameEl.textContent !== nextName) {
      record.nameEl.textContent = nextName
      record.nameEl.title = nextName
    }

    const nextStatus = downloadStatus(download)
    if (record.statusEl.textContent !== nextStatus) {
      record.statusEl.textContent = nextStatus
    }

    if (nextState === 'progressing') {
      if (!record.progressEl) {
        const progress = document.createElement('progress')
        progress.max = 1
        if (typeof record.metaEl.prepend === 'function') record.metaEl.prepend(progress)
        else record.metaEl.append(progress)
        record.progressEl = progress
      }
      if (typeof download.progress === 'number' && Number.isFinite(download.progress)) {
        const clamped = Math.min(1, Math.max(0, download.progress))
        if (record.progressEl.value !== clamped) record.progressEl.value = clamped
      } else {
        record.progressEl.removeAttribute?.('value')
      }
      const progressLabel = `${nextName} 下载进度`
      if (record.progressEl.getAttribute?.('aria-label') !== progressLabel) {
        record.progressEl.setAttribute('aria-label', progressLabel)
      }
    } else if (record.progressEl) {
      record.progressEl.remove?.()
      record.progressEl = null
    }

    const shouldShowButton = download.canShow === true && nextState === 'completed'
    if (shouldShowButton) {
      if (!record.showButtonEl) {
        const showButton = document.createElement('button')
        showButton.className = 'show-download-button'
        showButton.type = 'button'
        showButton.textContent = '显示位置'
        showButton.addEventListener('click', () => send('show-download', { id: download.id }))
        record.item.append(showButton)
        record.showButtonEl = showButton
      }
      const buttonLabel = `在文件夹中显示 ${nextName}`
      if (record.showButtonEl.getAttribute?.('aria-label') !== buttonLabel) {
        record.showButtonEl.setAttribute('aria-label', buttonLabel)
      }
    } else if (record.showButtonEl) {
      record.showButtonEl.remove?.()
      record.showButtonEl = null
    }
  }

  function createDownloadItemRecord(download) {
    const item = document.createElement('li')
    item.className = 'download-item'
    item.dataset.downloadId = download.id

    const icon = document.createElement('span')
    icon.className = 'download-icon'
    icon.setAttribute('aria-hidden', 'true')
    const fileIcon = document.createElement('span')
    fileIcon.className = 'fluent-icon icon-document'
    icon.append(fileIcon)

    const copy = document.createElement('div')
    copy.className = 'download-copy'
    const nameEl = document.createElement('p')
    nameEl.className = 'download-name'
    const metaEl = document.createElement('div')
    metaEl.className = 'download-meta'
    const statusEl = document.createElement('span')
    metaEl.append(statusEl)
    copy.append(nameEl, metaEl)
    item.append(icon, copy)

    const record = {
      id: download.id,
      item,
      nameEl,
      metaEl,
      statusEl,
      progressEl: null,
      showButtonEl: null,
    }
    updateDownloadItemRecord(record, download)
    return record
  }

  function renderDownloads() {
    const nextStructureKey = downloadsStructureKey(state.downloads)
    if (state.shellMode !== 'downloads' && nextStructureKey === lastHiddenDownloadStructureKey) {
      return
    }
    lastHiddenDownloadStructureKey = nextStructureKey

    const focusedElement = document.activeElement
    const focusedDownloadId = focusedElement
      ?.closest?.('.download-item')
      ?.getAttribute('data-download-id')
    const restoreDownloadAction = focusedElement?.classList?.contains('show-download-button')
    const focusWasInDialog = elements.downloadsDialog.contains(focusedElement)

    const nextIds = []
    const seenIds = new Set()
    const orderedItems = []
    for (const download of state.downloads) {
      if (!validDownloadEntry(download) || seenIds.has(download.id)) continue
      seenIds.add(download.id)
      let record = downloadItemNodes.get(download.id)
      if (record) {
        updateDownloadItemRecord(record, download)
      } else {
        record = createDownloadItemRecord(download)
        downloadItemNodes.set(download.id, record)
      }
      nextIds.push(download.id)
      orderedItems.push(record.item)
    }

    for (const [id, record] of downloadItemNodes.entries()) {
      if (!seenIds.has(id)) {
        record.item.remove?.()
        downloadItemNodes.delete(id)
      }
    }

    const sameOrder =
      nextIds.length === lastRenderedDownloadIds.length &&
      nextIds.every((id, index) => id === lastRenderedDownloadIds[index])
    if (!sameOrder) {
      if (
        typeof elements.downloadsList.insertBefore === 'function' &&
        'firstChild' in elements.downloadsList
      ) {
        let cursor = elements.downloadsList.firstChild ?? null
        for (const item of orderedItems) {
          if (item === cursor) {
            cursor = cursor.nextSibling ?? null
          } else if (cursor) {
            elements.downloadsList.insertBefore(item, cursor)
          } else {
            elements.downloadsList.append(item)
          }
        }
      } else {
        elements.downloadsList.replaceChildren(...orderedItems)
      }
      lastRenderedDownloadIds = nextIds
    }

    const renderedCount = orderedItems.length
    elements.downloadsEmpty.hidden = renderedCount !== 0
    elements.downloadsBadge.hidden = renderedCount === 0
    elements.downloadsBadge.textContent = ' · ' + renderedCount

    if (!focusWasInDialog) return
    if (restoreDownloadAction && focusedDownloadId) {
      const restoredAction = downloadItemNodes.get(focusedDownloadId)?.showButtonEl
      if (restoredAction) {
        if (document.activeElement !== restoredAction) restoredAction.focus()
        return
      }
    }
    if (!elements.downloadsDialog.contains(document.activeElement)) elements.downloadsClose.focus()
  }

  function clearOfflineRetry() {
    if (offlineRetryTimer) {
      clearTimeout(offlineRetryTimer)
      offlineRetryTimer = null
    }
  }

  function scheduleOfflineRetry() {
    if (state.shellMode !== 'offline' || state.loading.active || offlineRetryTimer) return
    const delayMs = OFFLINE_RETRY_DELAYS_MS[Math.min(offlineRetryAttempt, OFFLINE_RETRY_DELAYS_MS.length - 1)]
    const timer = setTimeout(() => {
      offlineRetryTimer = null
      if (state.shellMode !== 'offline' || state.loading.active) return
      offlineRetryAttempt = Math.min(offlineRetryAttempt + 1, OFFLINE_RETRY_DELAYS_MS.length - 1)
      reconnect({ automatic: true })
    }, delayMs)
    if (typeof timer?.unref === 'function') timer.unref()
    offlineRetryTimer = timer
  }

  function renderMode() {
    const mode = state.shellMode
    document.body.dataset.shellMode = mode
    const downloadsOpen = mode === 'downloads'
    const settingsOpen = mode === 'settings'
    const offlineOpen = mode === 'offline'
    elements.downloadsLayer.hidden = !downloadsOpen
    if (elements.settingsLayer) elements.settingsLayer.hidden = !settingsOpen
    elements.offlineWorkspace.hidden = !offlineOpen

    if (offlineOpen) {
      const isCustomActive = state.activeProfile.id !== 'prod'
      const hasCustom = hasCustomServerProfiles()
      elements.offlineRetry.disabled = state.loading.active
      const retryLabel = document.getElementById('retry-label')
      if (retryLabel) retryLabel.textContent = state.loading.active ? '正在重新连接…' : '重新连接'
      const offlineServer = document.getElementById('offline-server')
      if (offlineServer) {
        offlineServer.hidden = !isCustomActive
        offlineServer.textContent = isCustomActive ? (state.activeProfile.origin || '') : ''
      }
      if (elements.offlineSettings) {
        elements.offlineSettings.hidden = !hasCustom
      }
      elements.offlineTitle.textContent =
        state.error?.kind === 'load-failed' ? '页面加载失败' : '暂时无法连接'
      elements.offlineMessage.textContent = state.error?.message || '请检查网络连接，然后重试。'
      if (state.loading.active) {
        clearOfflineRetry()
        elements.offlineNetwork.textContent = '正在尝试重新连接…'
      } else {
        scheduleOfflineRetry()
        const nextSec = Math.round(
          OFFLINE_RETRY_DELAYS_MS[Math.min(offlineRetryAttempt, OFFLINE_RETRY_DELAYS_MS.length - 1)] / 1000,
        )
        elements.offlineNetwork.textContent =
          state.network === 'online'
            ? `网络已恢复，将在 ${nextSec} 秒后自动重连…`
            : `将在 ${nextSec} 秒后自动尝试重连…`
      }
    } else {
      clearOfflineRetry()
      offlineRetryAttempt = 0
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
    const previous = state
    state = normalizedState(nextState)
    if (previous.activeProfile.origin !== state.activeProfile.origin || previous.activeProfile.id !== state.activeProfile.id) {
      profileGeneration++
      isCheckingUpdate = false
      pendingUpdateActionError = null
      if (elements.updateDetails) elements.updateDetails.open = false
    }
    if (state.updateDownload.status !== previous.updateDownload.status || state.checkingUpdate) {
      pendingUpdateActionError = null
    }
    document.documentElement.dataset.theme = state.theme.mode
    document.documentElement.dataset.forcedColors = String(state.theme.forcedColors)
    document.documentElement.dataset.reduceTransparency = String(state.theme.reduceTransparency)
    if (state.platform) {
      document.body.dataset.platform = state.platform
    }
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

  elements.appVersionLabel?.addEventListener('click', () => {
    elements.updateSection?.scrollIntoView?.({ block: 'nearest' })
    elements.updateSection?.focus?.({ preventScroll: true })
  })
  elements.updatePill?.addEventListener('click', () => {
    elements.updateSection?.scrollIntoView?.({ block: 'nearest' })
    elements.updateSection?.focus?.({ preventScroll: true })
  })
  elements.downloadsClose.addEventListener('click', closeDownloads)
  elements.downloadsScrim.addEventListener('click', closeDownloads)
  elements.settingsClose?.addEventListener('click', closeSettings)
  elements.settingsScrim?.addEventListener('click', closeSettings)
  elements.openDownloadsFolder.addEventListener('click', () => send('open-downloads-folder'))
  function reconnect({ automatic = false } = {}) {
    if (state.shellMode !== 'offline' || state.loading.active || elements.offlineRetry.disabled) return
    clearOfflineRetry()
    if (!automatic) offlineRetryAttempt = 0
    elements.offlineRetry.disabled = true
    if (!send('reload')) elements.offlineRetry.disabled = false
  }
  elements.offlineRetry.addEventListener('click', () => reconnect())
  elements.offlineDownloads?.addEventListener('click', () => send('downloads-open'))
  elements.offlineSettings?.addEventListener('click', () => send('settings-open'))

  elements.addProfileForm?.addEventListener('submit', async (event) => {
    event.preventDefault()
    if (!bridge?.profiles?.addProfile) return
    const rawOrigin = elements.profileOriginInput?.value?.trim() || ''
    const origin = extractServerOrigin(rawOrigin)
    const name = elements.profileNameInput?.value?.trim() || ''
    if (!origin) return
    if (elements.addProfileSubmit) elements.addProfileSubmit.disabled = true
    setFeedback(elements.profileFeedback, '正在连接并验证服务地址…')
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
        setFeedback(elements.profileFeedback, res?.error || '请输入有效的 HTTPS 服务地址', 'error')
      }
    } catch {
      setFeedback(elements.profileFeedback, '连接服务失败，请检查地址和网络后重试', 'error')
    } finally {
      if (elements.addProfileSubmit) elements.addProfileSubmit.disabled = false
    }
  })

  function bindPreference(input, method) {
    input?.addEventListener('change', async () => {
      const feedback = document.getElementById('preferences-feedback')
      const next = input.checked
      input.disabled = true
      try {
        const result = await bridge?.settings?.[method]?.(next)
        if (!result?.ok) throw new Error()
        setFeedback(feedback, '')
      } catch {
        input.checked = !next
        setFeedback(feedback, '设置未保存，请检查系统权限后重试。', 'error')
      } finally {
        input.disabled = false
      }
    })
  }
  bindPreference(elements.settingAutoLaunch, 'setAutoLaunch')
  bindPreference(elements.settingCloseToTray, 'setCloseToTray')
  bindPreference(elements.settingRemoteAccess, 'setRemoteAccess')

  elements.openLocalSettingsBtn?.addEventListener('click', async () => {
    closeSettings()
    if (bridge?.localSettings?.open) {
      await bridge.localSettings.open()
    } else {
      send('open-local-settings')
    }
  })

  function bindUpdateButton(button, command, failure) {
    button?.addEventListener('click', async () => {
      if (button.disabled) return
      const action = command || button.dataset.action
      if (!command && !['download', 'install'].includes(action)) return
      const owner = profileGeneration
      pendingUpdateActionError = null
      if (action === 'check') isCheckingUpdate = true
      renderUpdateSurface()
      button.disabled = true
      try {
        const result = await callUpdateAction(action)
        if (owner !== profileGeneration || result?.cancelled || result?.error === 'profile-changed') return
        // Feed and downloader errors already have specific localised status messages.
        if (result?.ok === false && !result.status && !result.state) {
          pendingUpdateActionError = failure
        }
      } catch {
        if (owner === profileGeneration) pendingUpdateActionError = failure
      } finally {
        if (owner === profileGeneration) {
          if (action === 'check') isCheckingUpdate = false
          renderUpdateSurface()
        }
      }
    })
  }
  bindUpdateButton(elements.checkUpdateBtn, 'check', '无法检查更新，请稍后重试。')
  bindUpdateButton(elements.downloadUpdateBtn, null, '无法开始更新，请重新检查版本。')
  bindUpdateButton(elements.cancelUpdateDownloadBtn, 'cancel-download', '取消失败，请重试。')
  bindUpdateButton(elements.revealUpdateDownloadBtn, 'reveal-download', '找不到安装包，请重新检查更新。')
  bindUpdateButton(elements.openUpdateDownloadBtn, 'open-download', '无法打开浏览器，请检查默认浏览器设置。')

  function trapFocus(event, dialogEl) {
    if (!dialogEl) return
    const focusable = [
      ...dialogEl.querySelectorAll(
        'button:not(:disabled), input:not(:disabled), select:not(:disabled), textarea:not(:disabled), a[href], summary, [tabindex="0"]',
      ),
    ].filter((el) => !el.hidden && el.offsetParent !== null)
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

  window.addEventListener('offline', () => {
    wasOffline = true
    render({ ...state, network: 'offline' })
  })
  window.addEventListener('online', () => {
    const shouldReconnect =
      wasOffline &&
      state.shellMode === 'offline' &&
      (state.error?.kind === 'offline' || state.error?.kind === 'load-failed')
    wasOffline = false
    render({ ...state, network: 'online' })
    if (shouldReconnect) reconnect()
  })

  render(initialState)
  if (!bridge || typeof bridge.send !== 'function' || typeof bridge.subscribe !== 'function') {
    renderBridgeFailure()
    return
  }
  bridge.subscribe(render)
  send('ready')
}
